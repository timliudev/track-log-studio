/**
 * ECharts renders tooltip formatter output as HTML. Channel, lap and file names
 * come from user files, so every one of them must pass through here.
 */
export function escapeTooltipHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (char) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[char] ?? char,
  )
}
