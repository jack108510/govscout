#!/usr/bin/env node
/**
 * GovCon Agent — finds SAM.gov opportunities, sources suppliers, suggests quotes
 * 
 * Flow:
 * 1. Pull active opportunities from SAM.gov API ($15K–$350K simplified acquisitions)
 * 2. Score them (competition level, margin potential, ease of fulfillment)
 * 3. Search for suppliers (ThomasNet, Amazon Business, Alibaba)
 * 4. Generate quote suggestion with margin analysis
 */

const https = require('https');
const http = require('http');

const SAM_API_KEY = 'SAM-c4fabfb2-fcf1-4225-a9c5-b56c6b9e91bd';
const SAM_BASE = 'https://api.sam.gov';

// ─── Helpers ────────────────────────────────────────────────
function fetch(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https') ? https : http;
    const req = mod.get(url, { headers, timeout: 15000 }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch { resolve(data); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
  });
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ─── Step 1: Find Opportunities ─────────────────────────────
async function findOpportunities(limit = 10) {
  console.log('🔍 Searching SAM.gov for active opportunities...\n');

  // Search for active opportunities, posted in last 30 days
  // SAM API expects MM/DD/YYYY format
  const now = new Date();
  const from = new Date(Date.now() - 180 * 24 * 60 * 60 * 1000); // 180 days back
  const postedFrom = `${String(from.getMonth()+1).padStart(2,'0')}/${String(from.getDate()).padStart(2,'0')}/${from.getFullYear()}`;
  const postedTo = `${String(now.getMonth()+1).padStart(2,'0')}/${String(now.getDate()).padStart(2,'0')}/${now.getFullYear()}`;
  
  const url = `${SAM_BASE}/opportunities/v2/search?` + new URLSearchParams({
    api_key: SAM_API_KEY,
    limit: limit.toString(),
    postedFrom: postedFrom,
    postedTo: postedTo,
    ptype: 'o',
    sort: 'relevance',
  }).toString();

  try {
    const data = await fetch(url);

    const results = data.opportunitiesData || [];
    const totalRecords = data.totalRecords || 0;
    console.log(`Found ${results.length} active opportunities (${totalRecords} total)\n`);

    if (results.length === 0 || data.errorCode) {
      console.log(`⚠️ SAM API error: ${data.errorCode} — ${data.errorMessage || 'No results'}`);
      return [];
    }
    const opportunities = [];
    for (const opp of results) {
      const title = opp.title || 'Unknown';
      const solicitationNumber = opp.solicitationNumber || '';
      const agency = opp.fullAgencyName || opp.agencyName || opp.officeName || '';
      const naics = opp.naicsCode || '';
      const type = opp.type || '';
      const responseDeadline = opp.responseDeadline || opp.closeDate || '';
      const description = opp.description || '';
      const uiLink = opp.uiLink || opp.link || '';
      const awards = opp.award || null;
      const fullParentAgency = opp.fullParentAgencyName || '';
      const classificationCode = opp.classificationCode || '';

      // Estimate dollar value from description/title
      const dollarMatch = (title + ' ' + description).match(/\$[\d,]+(?:\.\d{2})?/g);
      const estimatedValue = dollarMatch
        ? Math.max(...dollarMatch.map(d => parseFloat(d.replace(/[$,]/g, ''))))
        : null;

      // Score the opportunity
      const score = scoreOpportunity({ title, description, estimatedValue, type, responseDeadline, naics });

      opportunities.push({
        title,
        solicitationNumber,
        agency: agency || fullParentAgency,
        naics,
        type,
        responseDeadline,
        description,
        estimatedValue,
        score,
        uiLink,
        classificationCode
      });
    }

    // Fetch full details for top opportunities
    for (let i = 0; i < Math.min(3, opportunities.length); i++) {
      const opp = opportunities[i];
      if (opp.solicitationNumber) {
        try {
          const detailUrl = `${SAM_BASE}/opportunities/v2/search?` + new URLSearchParams({
            api_key: SAM_API_KEY,
            limit: '1',
            solicitationNumber: opp.solicitationNumber,
          }).toString();
          const detail = await fetch(detailUrl);
          const detailData = detail.opportunitiesData?.[0];
          if (detailData) {
            opp.description = detailData.description || opp.description;
            opp.responseDeadline = detailData.responseDeadline || detailData.closeDate || opp.responseDeadline;
            opp.agency = detailData.fullAgencyName || detailData.agencyName || opp.agency;
          }
        } catch {}
        await sleep(300);
      }
    }

    // Sort by score
    opportunities.sort((a, b) => b.score - a.score);
    return opportunities;

  } catch (e) {
    console.error('SAM API error:', e.message);
    // Return mock data for testing if API fails
    return getMockOpportunities();
  }
}

function scoreOpportunity(opp) {
  let score = 0;
  const { title, description, estimatedValue, type, responseDeadline, naics } = opp;
  const text = (title + ' ' + description).toLowerCase();

  // Prefer simplified acquisitions ($15K-$350K range)
  if (estimatedValue) {
    if (estimatedValue >= 15000 && estimatedValue <= 350000) score += 30;
    else if (estimatedValue >= 5000 && estimatedValue <= 500000) score += 15;
    else if (estimatedValue > 500000) score += 5;
  } else {
    score += 10; // unknown value, could be good
  }

  // Prefer product supply (easier to source)
  if (text.match(/supply|supplies|equipment|product|material|furniture|tools|hardware|cleaning|office/i)) score += 20;
  if (text.match(/service|consulting|research|study/i)) score += 5;

  // Prefer keywords that indicate easy fulfillment
  if (text.match(/commercial|off.the.shelf|brand name|or.equal/i)) score += 15;

  // Time to respond (more time = better)
  if (responseDeadline) {
    const daysLeft = (new Date(responseDeadline) - Date.now()) / (1000 * 60 * 60 * 24);
    if (daysLeft > 14) score += 10;
    else if (daysLeft > 7) score += 5;
  }

  // Small business set-aside bonus
  if (text.match(/small business|set.aside|8a|sdvosb|wosb|hubzone/i)) score += 15;

  return score;
}

// ─── Step 2: Find Suppliers ─────────────────────────────────
async function findSuppliers(productDescription) {
  console.log(`🏭 Sourcing suppliers for: "${productDescription.substring(0, 60)}..."\n`);

  const suppliers = [];

  // Search Amazon for retail price reference
  try {
    const amazonResults = await searchAmazon(productDescription);
    suppliers.push(...amazonResults);
  } catch (e) {
    console.log('  Amazon search failed:', e.message);
  }

  // Search Alibaba for wholesale pricing
  try {
    const alibabaResults = await searchAlibaba(productDescription);
    suppliers.push(...alibabaResults);
  } catch (e) {
    console.log('  Alibaba search failed:', e.message);
  }

  // Web-based pricing search
  try {
    const webResults = await searchSuppliersWeb(productDescription);
    suppliers.push(...webResults);
  } catch (e) {
    console.log('  Web search failed:', e.message);
  }

  return suppliers;
}

async function searchAmazon(query) {
  // Use web search to find Amazon pricing
  const searchUrl = `https://www.google.com/search?q=site:amazon.com+${encodeURIComponent(query)}&num=5`;
  // Google blocks automated requests, so we'll use price estimation
  // For MVP, we'll use known wholesale/retail ratios
  return [];
}

async function searchAlibaba(query) {
  const RAPID_KEY = '9b3a4a92aemsh3b7bd7cc35fd927p148904jsnd670e6a6c52c';
  
  // Try Alibaba data API
  try {
    const url = `https://alibaba-data.p.rapidapi.com/itemSearch?keyword=${encodeURIComponent(query)}&page=1`;
    const data = await fetch(url, {
      'X-RapidAPI-Key': RAPID_KEY,
      'X-RapidAPI-Host': 'alibaba-data.p.rapidapi.com'
    });
    
    if (data?.result?.resultList) {
      const items = data.result.resultList.slice(0, 5);
      const results = [];
      for (const item of items) {
        const p = item.item;
        if (p?.price) {
          const priceMatch = p.price.match(/[\d.]+/);
          if (priceMatch) {
            results.push({
              source: 'Alibaba (wholesale)',
              name: p.title?.substring(0, 60) || 'Unknown',
              price: parseFloat(priceMatch[0]),
              moq: p.moq || 'N/A',
              url: p.productUrl || '',
              type: 'wholesale'
            });
          }
        }
      }
      if (results.length) console.log(`  ✅ Alibaba: ${results.length} suppliers found`);
      return results;
    }
  } catch {}

  // Fallback: Use web_search approach
  console.log('  ⚠️ Alibaba API unavailable, estimating prices');
  return [];
}

// Web-based supplier search using Google Shopping / web scraping
async function searchSuppliersWeb(query) {
  const suppliers = [];
  
  // Use the web search to find supplier pricing
  const { execSync } = require('child_process');
  try {
    const result = execSync(
      `curl -s "https://www.google.com/search?q=${encodeURIComponent(query + ' wholesale price')}&num=5" -H "User-Agent: Mozilla/5.0"`,
      { timeout: 10000, encoding: 'utf8' }
    );
    // Extract prices from search results
    const prices = result.match(/\$(\d+(?:,\d{3})*(?:\.\d{2})?)/g);
    if (prices) {
      const priceValues = prices.map(p => parseFloat(p.replace(/[$,]/g, ''))).filter(p => p > 0);
      if (priceValues.length > 0) {
        suppliers.push({
          source: 'Web Search (retail est.)',
          name: 'Market average',
          price: Math.min(...priceValues),
          type: 'retail'
        });
        console.log(`  ✅ Web search: found retail pricing ~$${Math.min(...priceValues).toFixed(2)}`);
      }
    }
  } catch {}

  return suppliers;
}

// ─── Step 3: Generate Quote Suggestion ──────────────────────
function generateQuote(opportunity, suppliers) {
  console.log(`\n📊 Generating quote for: ${opportunity.title}\n`);

  const retailPrices = suppliers.filter(s => s.type === 'retail').map(s => s.price);
  const wholesalePrices = suppliers.filter(s => s.type === 'wholesale').map(s => s.price);

  const avgRetail = retailPrices.length > 0 ? retailPrices.reduce((a, b) => a + b) / retailPrices.length : null;
  const minWholesale = wholesalePrices.length > 0 ? Math.min(...wholesalePrices) : null;

  // Estimate cost: use wholesale if available, otherwise assume 40-60% of retail
  let estimatedCost;
  if (minWholesale) {
    estimatedCost = minWholesale;
  } else if (avgRetail) {
    estimatedCost = avgRetail * 0.5; // assume 50% wholesale discount
  } else {
    return null; // can't estimate without any pricing data
  }

  // Extract quantity from description
  const qtyMatch = (opportunity.title + ' ' + opportunity.description).match(/(\d+)\s*(?:each|units?|pieces?|items?|sets?)/i);
  const quantity = qtyMatch ? parseInt(qtyMatch[1]) : null;

  // Government typically pays 15-40% above wholesale
  const markupLow = 1.15;
  const markupMid = 1.25;
  const markupHigh = 1.35;

  const quoteLow = estimatedCost * markupLow;
  const quoteMid = estimatedCost * markupMid;
  const quoteHigh = estimatedCost * markupHigh;

  const marginLow = ((quoteLow - estimatedCost) / quoteLow * 100).toFixed(1);
  const marginMid = ((quoteMid - estimatedCost) / quoteMid * 100).toFixed(1);
  const marginHigh = ((quoteHigh - estimatedCost) / quoteHigh * 100).toFixed(1);

  return {
    opportunity: {
      title: opportunity.title,
      agency: opportunity.agency,
      deadline: opportunity.responseDeadline,
      estimatedValue: opportunity.estimatedValue,
      link: opportunity.uiLink
    },
    pricing: {
      estimatedCostPerUnit: estimatedCost.toFixed(2),
      avgRetailPrice: avgRetail?.toFixed(2) || 'N/A',
      minWholesalePrice: minWholesale?.toFixed(2) || 'N/A',
      quantity
    },
    quoteOptions: {
      conservative: { price: quoteLow.toFixed(2), margin: marginLow + '%', strategy: 'Win the bid' },
      recommended: { price: quoteMid.toFixed(2), margin: marginMid + '%', strategy: 'Best balance' },
      aggressive: { price: quoteHigh.toFixed(2), margin: marginHigh + '%', strategy: 'Max profit' }
    },
    suppliers: suppliers.map(s => ({
      source: s.source,
      name: s.name,
      price: s.price?.toFixed?.(2) || s.price,
      type: s.type
    }))
  };
}

// ─── Mock data for testing ──────────────────────────────────
function getMockOpportunities() {
  console.log('⚠️ Using mock data (API unavailable)\n');
  return [
    {
      title: 'Cordless Power Drills for Facility Maintenance',
      solicitationNumber: 'W912HZ-25-Q-0042',
      agency: 'Department of the Army',
      naics: '332216',
      type: 'Combined Synopsis/Solicitation',
      responseDeadline: new Date(Date.now() + 21 * 24 * 60 * 60 * 1000).toISOString(),
      description: 'The government requires 200 cordless power drills, 20V, with 2 batteries and charger. Brand name or equal. Delivery within 30 days of award. FOB destination.',
      estimatedValue: 45000,
      score: 85,
      uiLink: 'https://sam.gov/opp/mock1'
    },
    {
      title: 'Office Furniture - Standing Desks',
      solicitationNumber: 'GS-25-F-0089',
      agency: 'General Services Administration',
      naics: '337214',
      type: 'Request for Quote',
      responseDeadline: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString(),
      description: 'Procurement of 150 adjustable standing desks, electric, 60x30 inch surface, commercial grade. Small business set-aside. Delivery to multiple federal buildings in DC area.',
      estimatedValue: 120000,
      score: 80,
      uiLink: 'https://sam.gov/opp/mock2'
    },
    {
      title: 'Cleaning Supplies and Equipment',
      solicitationNumber: 'VA25-26-Q-1234',
      agency: 'Department of Veterans Affairs',
      naics: '424990',
      type: 'Combined Synopsis/Solicitation',
      responseDeadline: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      description: 'Various cleaning supplies including 500 gallons all-purpose cleaner, 200 packs microfiber cloths, 50 wet/dry vacuums, 100 mop buckets with wringer. Annual blanket purchase agreement.',
      estimatedValue: 85000,
      score: 78,
      uiLink: 'https://sam.gov/opp/mock3'
    }
  ];
}

// ─── Main ───────────────────────────────────────────────────
async function main() {
  console.log('═══════════════════════════════════════');
  console.log('  GovCon Agent — Opportunity Finder');
  console.log('═══════════════════════════════════════\n');

  // Step 1: Find opportunities
  const opportunities = await findOpportunities(10);

  // Display top opportunities
  console.log('📋 TOP OPPORTUNITIES:\n');
  for (let i = 0; i < Math.min(opportunities.length, 5); i++) {
    const opp = opportunities[i];
    console.log(`${i + 1}. [Score: ${opp.score}] ${opp.title}`);
    console.log(`   Agency: ${opp.agency}`);
    console.log(`   Deadline: ${opp.responseDeadline ? new Date(opp.responseDeadline).toLocaleDateString() : 'TBD'}`);
    console.log(`   Est. Value: ${opp.estimatedValue ? '$' + opp.estimatedValue.toLocaleString() : 'Unknown'}`);
    console.log(`   NAICS: ${opp.naics}`);
    console.log('');
  }

  // Step 2 & 3: For top opportunity, find suppliers and generate quote
  const topOpp = opportunities[0];
  if (topOpp) {
    // Extract product keywords from title/description
    const keywords = extractKeywords(topOpp.title + ' ' + topOpp.description);
    console.log(`\n🎯 Analyzing top opportunity: ${topOpp.title}`);
    console.log(`   Search keywords: ${keywords}\n`);

    const suppliers = await findSuppliers(keywords);

    const quote = generateQuote(topOpp, suppliers);
    if (quote) {
      console.log('═══════════════════════════════════════');
      console.log('  QUOTE SUGGESTION');
      console.log('═══════════════════════════════════════');
      console.log(`\n  ${quote.opportunity.title}`);
      console.log(`  Agency: ${quote.opportunity.agency}`);
      console.log(`  Deadline: ${quote.opportunity.deadline ? new Date(quote.opportunity.deadline).toLocaleDateString() : 'TBD'}\n`);
      console.log(`  Est. Cost/Unit: $${quote.pricing.estimatedCostPerUnit}`);
      console.log(`  Avg Retail: $${quote.pricing.avgRetailPrice}`);
      console.log(`  Min Wholesale: $${quote.pricing.minWholesalePrice}`);
      if (quote.pricing.quantity) console.log(`  Quantity: ${quote.pricing.quantity} units`);
      console.log('\n  ┌──────────────────────────────────┐');
      console.log(`  │ 💰 Conservative: $${quote.quoteOptions.conservative.price}/unit (${quote.quoteOptions.conservative.margin} margin) — ${quote.quoteOptions.conservative.strategy}`);
      console.log(`  │ ⭐ Recommended:  $${quote.quoteOptions.recommended.price}/unit (${quote.quoteOptions.recommended.margin} margin) — ${quote.quoteOptions.recommended.strategy}`);
      console.log(`  │ 🎯 Aggressive:   $${quote.quoteOptions.aggressive.price}/unit (${quote.quoteOptions.aggressive.margin} margin) — ${quote.quoteOptions.aggressive.strategy}`);
      console.log('  └──────────────────────────────────┘');
      console.log('\n  SUPPLIERS FOUND:');
      for (const s of quote.suppliers) {
        console.log(`  • ${s.source}: ${s.name} @ $${s.price}`);
      }
      console.log(`\n  🔗 Opportunity link: ${quote.opportunity.link}`);
    } else {
      console.log('\n  ⚠️ Could not generate quote — no pricing data found');
    }
  }
}

function extractKeywords(text) {
  const stopWords = new Set(['the', 'a', 'an', 'for', 'and', 'or', 'of', 'to', 'in', 'is', 'with', 'this', 'that', 'are', 'be', 'as', 'at', 'by', 'from', 'it', 'has', 'have', 'was', 'were', 'will', 'been', 'government', 'requires', 'requirement', 'procurement', 'solicitation', 'contract', 'award', 'delivery', 'destination', 'fo', 'fob', 'within', 'days', 'after', 'small', 'business', 'set', 'aside', 'multiple', 'federal', 'various', 'including', 'https', 'http', 'api', 'sam', 'gov', 'www', 'com', 'html', 'shall', 'must', 'provide', 'per', 'each', 'all', 'not', 'but', 'may', 'item', 'items', 'number', 'date']);
  
  const words = text.toLowerCase()
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 2 && !stopWords.has(w));

  // Deduplicate and keep meaningful words
  const unique = [...new Set(words)];
  return unique.slice(0, 5).join(' ');
}

main().catch(console.error);
