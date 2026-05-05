#!/usr/bin/env node
/**
 * GovScout Builder — pulls real SAM.gov deals, sources suppliers, builds static page
 * Run daily via cron
 */

const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');

const SAM_KEY = 'SAM-c4fabfb2-fcf1-4225-a9c5-b56c6b9e91bd';
const RAPID_KEY = '9b3a4a92aemsh3b7bd7cc35fd927p148904jsnd670e6a6c52c';

function fetch(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https') ? https : http;
    const req = mod.get(url, { headers, timeout: 20000 }, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => { try { resolve(JSON.parse(data)); } catch { resolve(data); } });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
  });
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ─── Step 1: Pull opportunities ──────────────────
async function getOpportunities() {
  const now = new Date();
  const from = new Date(Date.now() - 60 * 86400000);
  const fmt = d => `${String(d.getMonth()+1).padStart(2,'0')}/${String(d.getDate()).padStart(2,'0')}/${d.getFullYear()}`;

  const url = `https://api.sam.gov/opportunities/v2/search?api_key=${SAM_KEY}&limit=50&postedFrom=${fmt(from)}&postedTo=${fmt(now)}`;
  
  console.log('📡 Fetching SAM.gov opportunities...');
  const data = await fetch(url);
  
  if (data.errorCode) {
    console.error(`❌ SAM API error: ${data.errorCode} — ${data.errorMessage}`);
    return [];
  }

  const opps = data.opportunitiesData || [];
  console.log(`✅ Found ${opps.length} opportunities (${data.totalRecords || 0} total)`);

  // Score and rank
  return opps.map(o => {
    const text = ((o.title || '') + ' ' + (o.description || '')).toLowerCase();
    let score = 0;

    // Product-focused bonus
    if (text.match(/supply|supplies|equipment|product|material|furniture|tools|hardware|cleaning|office|drill|desk|computer|laptop|monitor|chair|printer|scanner/)) score += 25;
    if (text.match(/commercial|off.the.shelf|brand.name|or.equal/)) score += 15;
    
    // Small business set-aside
    if (text.match(/small.business|set.aside|8a|sdvosb|wosb|hubzone/)) score += 15;
    
    // Dollar value in sweet spot
    const dollars = text.match(/\$([\d,]+(?:\.\d{2})?)/g);
    if (dollars) {
      const maxDollar = Math.max(...dollars.map(d => parseFloat(d.replace(/[$,]/g, ''))));
      if (maxDollar >= 15000 && maxDollar <= 350000) score += 30;
      else if (maxDollar >= 5000 && maxDollar <= 500000) score += 15;
    }

    // Good timeframe
    const dl = o.responseDeadline || o.closeDate;
    if (dl) {
      const days = (new Date(dl) - Date.now()) / 86400000;
      if (days > 14) score += 10;
      else if (days > 5) score += 5;
    }

    // Penalty for complex services
    if (text.match(/research|study|consulting.*service|training.*service|professional.*service/)) score -= 20;

    return { ...o, _score: Math.max(0, score) };
  })
  .filter(o => o._score >= 20) // Only decent opportunities
  .sort((a, b) => b._score - a._score)
  .slice(0, 10); // Top 10
}

// ─── Step 2: Source suppliers ─────────────────────
async function sourceSuppliers(keywords) {
  const suppliers = [];

  // Alibaba
  try {
    const url = `https://alibaba-data.p.rapidapi.com/itemSearch?keyword=${encodeURIComponent(keywords)}&page=1`;
    const data = await fetch(url, {
      'X-RapidAPI-Key': RAPID_KEY,
      'X-RapidAPI-Host': 'alibaba-data.p.rapidapi.com'
    });
    const items = data?.result?.resultList || [];
    for (const item of items.slice(0, 3)) {
      const p = item.item;
      const pm = (p?.price || '').match(/[\d.]+/);
      if (pm) {
        suppliers.push({
          source: 'Alibaba',
          name: p.title?.substring(0, 50) || 'Supplier',
          price: parseFloat(pm[0]),
          moq: p.moq || null,
          type: 'wholesale'
        });
      }
    }
    if (suppliers.length) console.log(`  ✅ Alibaba: ${suppliers.length} suppliers`);
  } catch (e) {
    console.log(`  ⚠️ Alibaba: ${e.message}`);
  }

  return suppliers;
}

function extractKeywords(text) {
  const stops = new Set(['the','a','an','for','and','or','of','to','in','is','with','this','that','are','be','as','at','by','from','it','has','have','was','were','will','been','government','requires','procurement','solicitation','contract','award','delivery','within','days','after','small','business','set','aside','multiple','federal','various','including','shall','must','provide','per','each','all','not','but','may','item','items','number','date','need','needs','work','order','request','purchase','quantity','required']);
  return [...new Set(text.toLowerCase().replace(/https?:\/\/\S+/g,'').replace(/[^a-z0-9\s-]/g,' ').split(/\s+/).filter(w => w.length > 2 && !stops.has(w)))].slice(0, 5).join(' ');
}

function extractValue(text) {
  const m = text.match(/\$([\d,]+(?:\.\d{2})?)/g);
  if (!m) return null;
  return Math.max(...m.map(d => parseFloat(d.replace(/[$,]/g, ''))));
}

// ─── Step 3: Build deals ─────────────────────────
async function buildDeals(opportunities) {
  const deals = [];

  for (const opp of opportunities) {
    const title = opp.title || 'Untitled';
    const desc = opp.description || '';
    const text = title + ' ' + desc;
    const keywords = extractKeywords(text);
    const estVal = extractValue(text);

    console.log(`\n🎯 Analyzing: ${title.substring(0, 50)}...`);
    console.log(`   Keywords: ${keywords}`);

    // Source suppliers
    const suppliers = await sourceSuppliers(keywords);
    await sleep(500); // rate limit

    // Calculate pricing
    const wholesalePrices = suppliers.filter(s => s.type === 'wholesale').map(s => s.price);
    const costPerUnit = wholesalePrices.length ? Math.min(...wholesalePrices) : (estVal ? estVal * 0.5 / 10 : null); // rough estimate

    let quoteOptions = null;
    let profit = 0;

    if (costPerUnit) {
      const qLow = costPerUnit * 1.15;
      const qMid = costPerUnit * 1.25;
      const qHigh = costPerUnit * 1.35;
      quoteOptions = [
        { price: qLow.toFixed(2), margin: Math.round((1 - costPerUnit/qLow) * 100) },
        { price: qMid.toFixed(2), margin: Math.round((1 - costPerUnit/qMid) * 100) },
        { price: qHigh.toFixed(2), margin: Math.round((1 - costPerUnit/qHigh) * 100) }
      ];
      profit = (qMid - costPerUnit) * (estVal ? Math.round(estVal / qMid) : 10);
    }

    deals.push({
      title,
      agency: opp.fullAgencyName || opp.agencyName || opp.fullParentAgencyName || 'Federal Agency',
      naics: opp.naicsCode || null,
      description: desc.substring(0, 500),
      estimatedValue: estVal,
      deadline: opp.responseDeadline || opp.closeDate || null,
      score: opp._score,
      link: opp.uiLink || opp.link || null,
      costPerUnit: costPerUnit || 0,
      profit: Math.round(profit),
      margin: quoteOptions ? quoteOptions[1].margin : null,
      quoteOptions,
      suppliers: suppliers.map(s => ({ source: s.source, name: s.name, price: s.price, moq: s.moq }))
    });
  }

  return deals;
}

// ─── Step 4: Build page ──────────────────────────
function buildPage(deals) {
  const template = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  const html = template.replace('DEAL_DATA_PLACEHOLDER', JSON.stringify(deals));
  
  const outPath = path.join(__dirname, 'dist', 'index.html');
  fs.mkdirSync(path.join(__dirname, 'dist'), { recursive: true });
  fs.writeFileSync(outPath, html);
  console.log(`\n📄 Page built: ${outPath}`);
  return outPath;
}

// ─── Main ────────────────────────────────────────
async function main() {
  console.log('══════════════════════════════════════');
  console.log('  GovScout Builder');
  console.log('══════════════════════════════════════\n');

  const opportunities = await getOpportunities();

  if (!opportunities.length) {
    console.log('\n⚠️ No qualifying opportunities found today');
    // Still build page with empty state
    buildPage([]);
    return;
  }

  console.log(`\n📊 Top ${opportunities.length} opportunities to analyze`);

  const deals = await buildDeals(opportunities);
  buildPage(deals);

  console.log(`\n✅ Done! ${deals.length} deals published`);
  console.log(`   Total estimated profit: $${deals.reduce((s,d) => s + d.profit, 0).toLocaleString()}`);
}

main().catch(e => {
  console.error('Fatal:', e);
  process.exit(1);
});
