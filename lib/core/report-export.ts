import { reportSchema } from './contracts';
import {
  captureScope,
  coverageFields,
  eventRow,
  imageFields,
  noCoverageGaps,
  reportFields,
  timelineColumns,
} from './report-view';

export function serializeJson(value: unknown) {
  return JSON.stringify(reportSchema.parse(value), null, 2) + '\n';
}

const entities: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(text: string) {
  return text.replace(/[&<>"']/g, (character) => entities[character]!);
}

function fields(entries: [string, string][]) {
  return `<dl>${entries.map(([label, value]) => `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`).join('')}</dl>`;
}

export function serializeHtml(value: unknown) {
  const report = reportSchema.parse(value);
  const gaps = coverageFields(report.coverage);
  const rows = report.events.map((event) => {
    const { sequence, offset, kind, page, source, details } = eventRow(event);
    return `<tr>${[sequence, offset, kind, page, source].map((cell) => `<td>${escapeHtml(cell)}</td>`).join('')}<td>${fields(details)}</td></tr>`;
  });
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>BugTrace report</title>
<style>
body { margin: 2rem auto; padding: 0 1rem; max-width: 72rem; color: #172535; background: #fff; font: 1rem/1.5 system-ui, sans-serif; }
h1, h2 { line-height: 1.15; }
dl { margin: 0; }
dl div { display: flex; flex-wrap: wrap; gap: .25rem .75rem; }
dt { font-weight: 600; }
dd { margin: 0; overflow-wrap: anywhere; }
.table { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
th, td { border-bottom: 1px solid #ccd6df; padding: .6rem; text-align: left; vertical-align: top; }
th { background: #eef3f7; }
img { display: block; max-width: 100%; height: auto; }
</style>
</head>
<body>
<main>
<h1>BugTrace report</h1>
<section><h2>Recording details</h2>${fields(reportFields(report))}</section>
<section><h2>Coverage</h2><p>${escapeHtml(captureScope)}</p>${gaps.length ? fields(gaps) : `<p>${escapeHtml(noCoverageGaps)}</p>`}</section>
${report.image ? `<section><h2>${report.image.png ? 'Screenshot' : 'Attachment metadata'}</h2>${report.image.png ? `<img src="${escapeHtml(report.image.png)}" alt="Approved fixture screenshot">` : ''}${fields(imageFields(report.image))}</section>` : ''}
<section><h2>Timeline</h2>
<p>${report.events.length} saved events</p>
${rows.length ? `<div class="table"><table aria-label="Timeline"><thead><tr>${timelineColumns.map((column) => `<th scope="col">${escapeHtml(column)}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>` : '<p>No events were saved.</p>'}
</section>
</main>
</body>
</html>
`;
}
