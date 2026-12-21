// Sends email through Brevo's API (free plan: 300 emails a day). Used only for password reset links.
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export const mailEnabled = (env = process.env) => !!(env.BREVO_API_KEY && env.MAIL_FROM);

export async function sendEmail({ to, subject, html, text }, env = process.env, fetchImpl = fetch) {
  if (!mailEnabled(env)) throw new Error('Email is not set up: add BREVO_API_KEY and MAIL_FROM on Render.');
  const res = await fetchImpl('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': env.BREVO_API_KEY, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      sender: { name: env.MAIL_FROM_NAME || 'Creekstone Contractors', email: env.MAIL_FROM },
      to: [{ email: to }], subject, htmlContent: html, textContent: text
    })
  });
  if (!res.ok) throw new Error(`Brevo said ${res.status}: ${(await res.text().catch(() => '')).slice(0, 300)}`);
}

export function resetEmail({ user, link, minutes }) {
  const hi = user.display_name || user.username;
  const subject = 'Reset your Creekstone Contractors password';
  const text = `Hi ${hi},\n\nSomeone (hopefully you) asked to reset the password for the account "${user.username}" on the Creekstone Estates Contractor Inventory.\n\nChoose a new password here: ${link}\n\nThe link works once and expires in ${minutes} minutes. If you didn't ask for this, you can ignore this email and your password stays the same.`;
  const html = `<div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;max-width:520px;color:#102a33">
    <h2 style="margin:0 0 8px;color:#0e5566">Reset your password</h2>
    <p>Hi ${esc(hi)},</p>
    <p>Someone (hopefully you) asked to reset the password for the account <b>${esc(user.username)}</b> on the Creekstone Estates Contractor Inventory.</p>
    <p style="margin:22px 0"><a href="${esc(link)}" style="background:#0e5566;color:#fff;padding:11px 18px;border-radius:10px;text-decoration:none;font-weight:700">Choose a new password</a></p>
    <p style="color:#4b636b;font-size:14px">The link works once and expires in ${minutes} minutes. If you didn't ask for this, ignore this email and your password stays the same.</p>
  </div>`;
  return { subject, html, text };
}
