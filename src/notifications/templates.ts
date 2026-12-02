/**
 * Product and variant titles come from the merchant's catalog: they are escaped before
 * going into HTML, so a title like `<img onerror=...>` cannot inject markup into the e-mail.
 */
export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export interface RestockEmailInput {
  productTitle: string;
  variantTitle: string | null;
  productUrl: string;
  unsubscribeUrl: string;
}

export function renderRestockEmail(input: RestockEmailInput): { subject: string; html: string; text: string } {
  const name = input.variantTitle ? `${input.productTitle} - ${input.variantTitle}` : input.productTitle;
  const subject = `Back in stock: ${name}`;
  const text = [
    `Good news: ${name} is back in stock.`,
    `Shop it here: ${input.productUrl}`,
    '',
    `You received this e-mail because you asked to be notified. Unsubscribe: ${input.unsubscribeUrl}`,
  ].join('\n');
  const html = `<!doctype html>
<html><body style="font-family:Arial,sans-serif;color:#111;line-height:1.5">
  <p>Good news: <strong>${escapeHtml(name)}</strong> is back in stock.</p>
  <p><a href="${escapeHtml(input.productUrl)}" style="display:inline-block;padding:12px 20px;background:#111;color:#fff;text-decoration:none">Shop now</a></p>
  <p style="font-size:12px;color:#666">You received this e-mail because you asked to be notified.
  <a href="${escapeHtml(input.unsubscribeUrl)}" style="color:#666">Unsubscribe</a></p>
</body></html>`;
  return { subject, html, text };
}
