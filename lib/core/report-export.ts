import evidenceStyles from '../../components/ui/evidence.css?raw';
import themeStyles from '../../components/ui/theme.css?raw';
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
  return `<dl class="fields">${entries.map(([label, value]) => `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`).join('')}</dl>`;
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
${themeStyles}
${evidenceStyles}
main { max-width: 72rem; margin-inline: auto; padding: var(--space-6) var(--space-4); }
section { display: grid; gap: var(--space-3); margin-top: var(--space-5); padding-top: var(--space-4); border-top: 1px solid var(--border); }
.attachment img { max-height: 32rem; object-fit: contain; }
</style>
</head>
<body>
<main>
<h1>BugTrace report</h1>
<section><h2>Recording details</h2>${fields(reportFields(report))}</section>
<section><h2>Coverage</h2><p>${escapeHtml(captureScope)}</p>${gaps.length ? fields(gaps) : `<p>${escapeHtml(noCoverageGaps)}</p>`}</section>
<section><h2>Timeline</h2>
<p>${report.events.length} saved events</p>
${rows.length ? `<div class="table-wrap" tabindex="0" role="region" aria-label="Timeline rows"><table aria-label="Timeline"><thead><tr>${timelineColumns.map((column) => `<th scope="col">${escapeHtml(column)}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>` : '<p>No events were saved.</p>'}
</section>
${report.image ? `<section class="attachment"><h2>${report.image.png ? 'Screenshot' : 'Attachment metadata'}</h2>${report.image.png ? `<img class="report-screenshot" src="${escapeHtml(report.image.png)}" alt="Approved fixture screenshot">` : ''}${fields(imageFields(report.image))}</section>` : ''}
</main>
</body>
</html>
`;
}
