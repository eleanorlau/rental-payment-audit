// Reads transactions out of a bank statement PDF (built around Macquarie's layout).
// Everything runs on the device: pdf.js extracts the positioned text, then we rebuild
// table rows from it. Exposes window.parseStatementPdf(arrayBuffer).
(() => {
  const PDFJS_SRC = 'vendor/pdfjs/pdf.min.js';
  const WORKER_SRC = 'vendor/pdfjs/pdf.worker.min.js';

  const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
  const MON = 'jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec';
  // "13 Mar", "13 Mar 24", "13 March 2024", "13-Mar-2024"
  const TEXT_DATE_RE = new RegExp(`^(\\d{1,2})[ \\-]?(${MON})[a-z]*\\.?(?:[ \\-,]+(\\d{4}|\\d{2}))?\\b`, 'i');
  // "Mar 12", "March 12, 2024" (Macquarie transaction listings)
  const MONTH_DAY_RE = new RegExp(`^(${MON})[a-z]*\\.? (\\d{1,2})(?:,? (\\d{4}))?\\b`, 'i');
  // "Mar 2026" on its own: a month heading that gives the year for the "Mar 12" rows under it.
  const MONTH_HEADING_RE = new RegExp(`^(${MON})[a-z]* (\\d{4})$`, 'i');
  // "13/03/2024", "13.03.24"
  const NUM_DATE_RE = /^(\d{1,2})[\/.](\d{1,2})[\/.](\d{4}|\d{2})\b/;
  // "1,234.56", "$1,234.56", "-12.00", "(12.00)", "1,234.56 CR"
  const AMOUNT_RE = /^(-|\()?\$?(\d{1,3}(?:,\d{3})*|\d+)\.(\d{2})\)?(?:\s*(CR|DR))?$/i;

  const OPENING_RE = /\b(OPENING BALANCE|BALANCE BROUGHT FORWARD|BROUGHT FORWARD)\b/i;
  const SKIP_RE = /\b(CLOSING BALANCE|CARRIED FORWARD|TOTALS?\b|BALANCE CARRIED|SUB-?TOTAL)\b/i;

  let pdfjsPromise = null;
  function loadPdfJs() {
    if (window.pdfjsLib) return Promise.resolve(window.pdfjsLib);
    if (!pdfjsPromise) {
      pdfjsPromise = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = PDFJS_SRC;
        s.onload = () => {
          window.pdfjsLib.GlobalWorkerOptions.workerSrc = WORKER_SRC;
          resolve(window.pdfjsLib);
        };
        s.onerror = () => { pdfjsPromise = null; reject(new Error('Could not load the PDF reader.')); };
        document.head.appendChild(s);
      });
    }
    return pdfjsPromise;
  }

  // ---------- Text extraction ----------
  // Returns lines per page: [{ y, items: [{ str, x, right }] }], top to bottom, items left to right.
  async function extractLines(data) {
    const pdfjsLib = await loadPdfJs();
    // isEvalSupported:false blocks the font-compilation path behind CVE-2024-4367.
    const doc = await pdfjsLib.getDocument({ data, isEvalSupported: false }).promise;
    const pages = [];
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      const items = content.items
        .filter(it => it.str && it.str.trim())
        .map(it => ({ str: it.str.trim(), x: it.transform[4], y: it.transform[5], right: it.transform[4] + it.width, h: Math.abs(it.transform[3]) || 8 }));
      items.sort((a, b) => b.y - a.y || a.x - b.x);
      const lines = [];
      for (const it of items) {
        const line = lines.find(l => Math.abs(l.y - it.y) <= Math.max(2, it.h * 0.35));
        if (line) line.items.push(it);
        else lines.push({ y: it.y, h: it.h, items: [it] });
      }
      for (const l of lines) l.items.sort((a, b) => a.x - b.x);
      lines.sort((a, b) => b.y - a.y);
      pages.push(lines);
    }
    return pages;
  }

  // Splits a line into words with positions, so "13 Mar Woolworths" in one item still parses.
  function lineTokens(line) {
    const out = [];
    for (const it of line.items) {
      // Keep amounts with a trailing CR/DR together.
      const parts = it.str.split(/\s{2,}/);
      const width = (it.right - it.x) / Math.max(1, it.str.length);
      let offset = 0;
      for (const part of parts) {
        const start = it.str.indexOf(part, offset);
        offset = start + part.length;
        out.push({ str: part, x: it.x + start * width, right: it.x + offset * width });
      }
    }
    // Attach a lone CR/DR to the amount before it.
    for (let i = out.length - 1; i > 0; i--) {
      if (/^(CR|DR)$/i.test(out[i].str) && AMOUNT_RE.test(out[i - 1].str)) {
        out[i - 1] = { str: `${out[i - 1].str} ${out[i].str}`, x: out[i - 1].x, right: out[i].right };
        out.splice(i, 1);
      }
    }
    return out;
  }

  function parseAmount(s) {
    const m = AMOUNT_RE.exec(s.trim());
    if (!m) return null;
    let n = parseFloat(`${m[2].replace(/,/g, '')}.${m[3]}`);
    if (m[1] || (m[4] && m[4].toUpperCase() === 'DR')) n = -n;
    return n;
  }

  // ---------- Dates ----------
  // Latest full date printed anywhere (statement period end / issue date), so dates
  // printed without a year ("13 Mar") can be placed in the right year.
  function findLatestFullDate(pages) {
    let latest = null;
    const res = [
      new RegExp(`\\b(\\d{1,2})[ \\-]?(${MON})[a-z]*\\.?[ \\-,]+(\\d{4}|\\d{2})\\b`, 'gi'),
      /\b(\d{1,2})[\/.](\d{1,2})[\/.](\d{4}|\d{2})\b/g,
    ];
    for (const lines of pages) for (const l of lines) {
      const text = l.items.map(i => i.str).join(' ');
      for (const re of res) for (const m of text.matchAll(re)) {
        const d = matchDate(m[0]);
        if (!d || d.year === null) continue;
        const y = d.year < 100 ? d.year + 2000 : d.year;
        if (y < 2000 || y > 2100) continue;
        const dt = new Date(y, d.month, d.day);
        if (!latest || dt > latest) latest = dt;
      }
    }
    return latest;
  }

  function matchDate(text) {
    let m = TEXT_DATE_RE.exec(text);
    if (m) return { day: Number(m[1]), month: MONTHS[m[2].slice(0, 3).toLowerCase()], year: m[3] ? Number(m[3]) : null, length: m[0].length };
    m = MONTH_DAY_RE.exec(text);
    if (m) return { day: Number(m[2]), month: MONTHS[m[1].slice(0, 3).toLowerCase()], year: m[3] ? Number(m[3]) : null, length: m[0].length };
    m = NUM_DATE_RE.exec(text);
    if (m && Number(m[2]) >= 1 && Number(m[2]) <= 12) return { day: Number(m[1]), month: Number(m[2]) - 1, year: Number(m[3]), length: m[0].length };
    return null;
  }

  // ---------- Column layout ----------
  // Uses the table header ("Debits", "Credits", "Balance", "Date") to know which column an amount sits in.
  function findHeader(lines) {
    for (const l of lines) {
      const cols = {};
      for (const t of lineTokens(l)) {
        const s = t.str.toLowerCase();
        if (/^(debits?|withdrawals?|money out|paid out)$/.test(s)) cols.debit = t;
        else if (/^(credits?|deposits?|money in|paid in)$/.test(s)) cols.credit = t;
        else if (/^balance( \$)?$/.test(s)) cols.balance = t;
        else if (/^(transaction )?date$/.test(s)) cols.date = t;
        else if (/^(transaction )?(description|details|narrative|particulars)$/.test(s)) cols.desc = t;
      }
      if ((cols.debit && cols.credit) || (cols.balance && (cols.debit || cols.credit))) return { y: l.y, cols };
    }
    return null;
  }

  function nearestColumn(token, cols) {
    let best = null, bestDist = Infinity;
    for (const name of ['debit', 'credit', 'balance']) {
      const c = cols[name];
      if (!c) continue;
      // Amounts are usually right-aligned under their header; compare right edges, then centres.
      const d = Math.min(Math.abs(token.right - c.right), Math.abs((token.x + token.right) / 2 - (c.x + c.right) / 2));
      if (d < bestDist) { bestDist = d; best = name; }
    }
    return best;
  }

  // ---------- Main ----------
  async function parseStatementPdf(data) {
    const pages = await extractLines(data);
    const latest = findLatestFullDate(pages) || new Date();

    const txs = [];
    const warnings = [];
    let header = null;
    let openingBalance = null;
    let lastDate = null;
    let headingYear = null;
    let last = null; // last transaction, for multi-line descriptions

    for (const lines of pages) {
      const pageHeader = findHeader(lines);
      header = pageHeader || header;
      for (const line of lines) {
        // On pages with a header, ignore everything above it (addresses, account summary).
        if (pageHeader && line.y >= pageHeader.y) { last = null; continue; }
        const tokens = lineTokens(line);
        const amounts = [], words = [];
        for (const t of tokens) {
          const n = parseAmount(t.str);
          if (n !== null) amounts.push({ ...t, value: n });
          else words.push(t);
        }
        let text = words.map(w => w.str).join(' ').replace(/\s+/g, ' ').trim();

        const heading = !amounts.length && MONTH_HEADING_RE.exec(text);
        if (heading) { headingYear = Number(heading[2]); last = null; continue; }

        if (OPENING_RE.test(text)) {
          if (amounts.length) openingBalance = amounts[amounts.length - 1].value;
          last = null;
          continue;
        }
        if (SKIP_RE.test(text)) { last = null; continue; }

        // Date: at the start of the line, or in the "Date" column when the header has one.
        let date = null, dateWord = -1;
        const d = matchDate(text);
        if (d) {
          date = d;
          text = text.slice(d.length).trim();
        } else if (header && header.cols.date) {
          const dateCol = header.cols.date;
          dateWord = words.findIndex(w => w.right >= dateCol.x - 20 && w.x <= dateCol.right + 20 && matchDate(w.str));
          if (dateWord >= 0) {
            date = matchDate(words[dateWord].str);
            text = words.filter((_, j) => j !== dateWord).map(w => w.str).join(' ').replace(/\s+/g, ' ').trim();
          }
        }
        if (date && date.year === null && headingYear) date = { ...date, year: headingYear };
        // With a "Description" column, keep only its text (drops e.g. Macquarie's "Transaction" type column).
        const descCol = header && header.cols.desc;
        if (descCol) {
          text = words
            .filter((w, j) => j !== dateWord && w.right > descCol.x - 3 && !(d && w.x < descCol.x - 3))
            .map(w => w.str).join(' ').replace(/\s+/g, ' ').trim();
        }

        if (!amounts.length) {
          // Text-only line straight under a transaction is the rest of its description.
          const gap = last && last.page === pages.indexOf(lines) ? last.y - line.y : Infinity;
          if (last && text && !date && gap < (line.h || 8) * 2.6) {
            last.narration = `${last.narration} ${text}`.trim();
            last.y = line.y;
          } else if (!date) {
            last = null;
          }
          if (date) lastDate = date;
          continue;
        }

        if (!text && !date) { last = null; continue; }
        // Undated rows only count when they continue the table (same-day rows); this keeps
        // summary lines after the table ("Interest earned 12.34") out.
        const flowGap = last && last.page === pages.indexOf(lines) ? last.y - line.y : Infinity;
        if (!date && flowGap > (line.h || 8) * 3.2) { last = null; continue; }
        if (date) lastDate = date;
        if (!lastDate) continue;

        let debit = 0, credit = 0, balance = null;
        if (header && amounts.length) {
          for (const a of amounts) {
            const col = nearestColumn(a, header.cols);
            if (col === 'balance') balance = a.value;
            else if (col === 'credit') credit += Math.abs(a.value);
            else if (col === 'debit') debit += Math.abs(a.value);
          }
        } else {
          // No header: last figure is the balance when there are two, sign comes from the balance change.
          const amt = amounts[0].value;
          if (amounts.length > 1) balance = amounts[amounts.length - 1].value;
          const prev = txs.length ? txs[txs.length - 1].balance : openingBalance;
          if (balance !== null && prev !== null && prev !== undefined) {
            if (Math.abs(prev + Math.abs(amt) - balance) < 0.005) credit = Math.abs(amt);
            else debit = Math.abs(amt);
          } else if (amt < 0) debit = -amt;
          else if (/\bCR\b/i.test(amounts[0].str)) credit = amt;
          else debit = amt;
        }
        if (!debit && !credit) { last = null; continue; }

        const tx = { dateParts: lastDate, narration: text, debit, credit, balance, page: pages.indexOf(lines), y: line.y };
        txs.push(tx);
        last = tx;
      }
    }

    // Resolve years: a date without one takes the latest year that doesn't put it after the statement.
    const cutoff = new Date(latest.getFullYear(), latest.getMonth(), latest.getDate() + 7);
    const rows = [];
    for (const t of txs) {
      let { day, month, year } = t.dateParts;
      if (year !== null && year < 100) year += 2000;
      if (year === null) {
        year = cutoff.getFullYear();
        if (new Date(year, month, day) > cutoff) year -= 1;
      }
      rows.push({ date: new Date(year, month, day), narration: t.narration, debit: t.debit, credit: t.credit, balance: t.balance });
    }

    // Check the maths: each running balance should equal the previous one plus credits minus debits.
    let prev = openingBalance, checked = 0, mismatches = 0;
    for (const r of rows) {
      if (r.balance === null) { if (prev !== null) prev = prev - r.debit + r.credit; continue; }
      if (prev !== null) {
        checked++;
        if (Math.abs(prev - r.debit + r.credit - r.balance) > 0.005) mismatches++;
      }
      prev = r.balance;
    }
    if (!rows.length) warnings.push('No transactions found. If this is a scanned statement, download the PDF from online banking instead.');
    if (mismatches) warnings.push(`${mismatches} of ${checked} running balances don't add up — some rows may be missing or mis-read.`);

    return { rows, checked, mismatches, warnings };
  }

  window.parseStatementPdf = parseStatementPdf;
})();
