#!/usr/bin/env node
// Builds quotes/bible-kjv.json from bible-api.com (King James Version, public domain).
// The verse text is fetched, not typed, so it is exact. Re-run after editing the lists below:
//   node scripts/build-bible.mjs
// Chosen for a Seventh-day Adventist reader: peace, rest and trust, family and friendship,
// health, the blessed hope of Christ's return, and a separate Sabbath set shown from Friday
// sunset to Saturday sunset. Verses that read as the dead being in heaven now are left out.
import { writeFileSync } from 'node:fs';

const DAILY = [
  'Philippians 4:6-7', 'John 14:27', 'Isaiah 26:3', 'Psalm 23:1-3', 'Matthew 11:28-29',
  'Psalm 46:10', 'Psalm 4:8', 'Numbers 6:24-26', 'Romans 15:13', 'Colossians 3:15',
  '2 Thessalonians 3:16', 'Isaiah 40:31', 'Proverbs 3:5-6', 'Jeremiah 29:11', 'Psalm 121:1-2',
  'Lamentations 3:22-23', '1 Peter 5:7', 'Psalm 55:22', 'Matthew 6:34', 'Joshua 1:9',
  'Psalm 16:11', 'Isaiah 41:10', 'John 16:33', 'Psalm 29:11', 'Psalm 62:1-2',
  'Zephaniah 3:17', 'Deuteronomy 31:8', '2 Timothy 1:7', 'Romans 8:28', 'Psalm 30:5',
  'Psalm 37:7', 'Hebrews 13:5', 'Psalm 91:1-2', 'Isaiah 30:15', 'Psalm 34:8',
  'Galatians 5:22-23', 'Psalm 119:165', 'Isaiah 54:10', 'Psalm 27:1', 'Micah 6:8',
  // family and friends
  'Proverbs 17:17', 'Ecclesiastes 4:9-10', 'John 15:12-13', '1 Corinthians 13:4', '1 Corinthians 13:13',
  'Psalm 133:1', 'Joshua 24:15#but as for me', 'Proverbs 22:6', 'Ruth 1:16', 'Ephesians 4:32',
  'Colossians 3:13-14', '1 John 4:7', 'Romans 12:10', 'Psalm 127:3', 'Proverbs 31:28',
  'Proverbs 18:24', 'Psalm 103:17', 'Isaiah 66:13', '1 Peter 4:8', 'Philippians 1:3',
  // health and the blessed hope
  '3 John 1:2', 'Proverbs 17:22', 'John 14:1-3', 'Titus 2:13', 'Revelation 21:4',
  'Revelation 22:20', 'Revelation 14:12', '1 Thessalonians 4:16-17', 'Psalm 118:24', 'Psalm 90:12',
];
const SABBATH = [
  'Genesis 2:2-3', 'Exodus 20:8', 'Mark 2:27', 'Hebrews 4:9-10', 'Ezekiel 20:12',
  'Isaiah 58:13', 'Isaiah 66:23', 'Luke 4:16', 'Psalm 92:1-2', 'Exodus 31:17',
  'Leviticus 23:3', 'Ezekiel 20:20', 'Matthew 11:28', 'Psalm 118:24',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 'Book 1:2#phrase' keeps the verse from that phrase on, for famous half-verses.
async function verse(entry) {
  const [ref, from] = entry.split('#');
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch('https://bible-api.com/' + encodeURIComponent(ref) + '?translation=kjv');
    if (res.status === 429) { await sleep(10000); continue; }
    if (!res.ok) throw new Error(ref + ': HTTP ' + res.status);
    const d = await res.json();
    let text = d.text.replace(/\s+/g, ' ').trim();
    if (from) {
      const i = text.toLowerCase().indexOf(from.toLowerCase());
      if (i < 0) throw new Error(entry + ': phrase not found');
      text = text[i].toUpperCase() + text.slice(i + 1);
    }
    text = text.replace(/[:;,]$/, '…'); // verse ends mid-sentence
    return { text, by: d.reference + ' (KJV)' };
  }
  throw new Error(ref + ': rate limited');
}
const out = { daily: [], sabbath: [] };
for (const [set, refs] of [['daily', DAILY], ['sabbath', SABBATH]]) {
  for (const ref of refs) {
    out[set].push(await verse(ref));
    process.stderr.write('.');
    await sleep(2200); // bible-api.com allows 15 requests per 30 seconds
  }
}
writeFileSync(new URL('../quotes/bible-kjv.json', import.meta.url), JSON.stringify(out, null, 1) + '\n');
console.error('\nwrote ' + out.daily.length + ' daily + ' + out.sabbath.length + ' sabbath verses');
