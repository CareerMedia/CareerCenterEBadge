import type { AppConfig } from '../../../../../shared/src/index.js';
import type { RenderedEmail } from './types.js';

const ACCENT = '#d22030';

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function brandLogoUrl(config: AppConfig): string {
  return `${config.APP_BASE_URL.replace(/\/$/, '')}/brand/career-center-lockup.png`;
}

function layout(options: {
  config: AppConfig;
  preheader: string;
  title: string;
  bodyHtml: string;
  ctaLabel: string;
  ctaUrl: string;
  footerNote: string;
}): string {
  const logo = escapeHtml(brandLogoUrl(options.config));
  const title = escapeHtml(options.title);
  const ctaLabel = escapeHtml(options.ctaLabel);
  const ctaUrl = escapeHtml(options.ctaUrl);
  const preheader = escapeHtml(options.preheader);
  const footerNote = escapeHtml(options.footerNote);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title}</title>
</head>
<body style="margin:0;padding:0;background:#f4f4f5;font-family:Arial,Helvetica,sans-serif;color:#1f2937;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;">${preheader}</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5;padding:24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:8px;overflow:hidden;border:1px solid #e5e7eb;">
          <tr>
            <td style="padding:20px 24px;border-bottom:3px solid ${ACCENT};">
              <img src="${logo}" alt="CSUN Career Center" width="220" style="display:block;max-width:100%;height:auto;border:0;" />
            </td>
          </tr>
          <tr>
            <td style="padding:28px 24px 8px 24px;">
              <h1 style="margin:0 0 16px 0;font-size:22px;line-height:1.3;font-weight:700;color:#111827;">${title}</h1>
              ${options.bodyHtml}
            </td>
          </tr>
          <tr>
            <td style="padding:8px 24px 28px 24px;">
              <a href="${ctaUrl}" style="display:inline-block;background:${ACCENT};color:#ffffff;text-decoration:none;font-weight:700;font-size:15px;line-height:1;padding:14px 22px;border-radius:6px;">${ctaLabel}</a>
              <p style="margin:18px 0 0 0;font-size:13px;line-height:1.5;color:#6b7280;">
                If the button does not work, copy and paste this link into your browser:<br />
                <span style="word-break:break-all;color:#374151;">${ctaUrl}</span>
              </p>
            </td>
          </tr>
          <tr>
            <td style="padding:16px 24px;background:#fafafa;border-top:1px solid #e5e7eb;font-size:12px;line-height:1.5;color:#6b7280;">
              ${footerNote}<br />
              California State University, Northridge — Career Center<br />
              This message was sent for E-Badges staff account security. Do not forward this email.
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

export function renderStaffInvitationEmail(
  config: AppConfig,
  input: { displayName: string; actionUrl: string; invitedByName?: string }
): RenderedEmail {
  const name = escapeHtml(input.displayName);
  const invitedBy = input.invitedByName ? escapeHtml(input.invitedByName) : null;
  const subject = 'You are invited to CSUN Career Center E-Badges';
  const bodyHtml = `
    <p style="margin:0 0 12px 0;font-size:15px;line-height:1.55;">Hello ${name},</p>
    <p style="margin:0 0 12px 0;font-size:15px;line-height:1.55;">
      ${invitedBy ? `${invitedBy} invited you` : 'You have been invited'} to join the CSUN Career Center E-Badges staff portal.
      Accept the invitation to set your password and activate access.
    </p>
    <p style="margin:0 0 12px 0;font-size:15px;line-height:1.55;">This invitation link expires. If it no longer works, ask an active staff member to resend it.</p>
  `;
  const html = layout({
    config,
    preheader: 'Accept your staff invitation to E-Badges.',
    title: 'Staff invitation',
    bodyHtml,
    ctaLabel: 'Accept invitation',
    ctaUrl: input.actionUrl,
    footerNote: 'You received this email because a Career Center staff member invited you.'
  });
  const text = [
    `Hello ${input.displayName},`,
    '',
    invitedBy
      ? `${input.invitedByName} invited you to join the CSUN Career Center E-Badges staff portal.`
      : 'You have been invited to join the CSUN Career Center E-Badges staff portal.',
    'Accept the invitation to set your password and activate access.',
    '',
    `Accept invitation: ${input.actionUrl}`,
    '',
    'California State University, Northridge — Career Center',
    'Do not forward this email.'
  ].join('\n');
  return { subject, html, text };
}

export function renderPasswordRecoveryEmail(
  config: AppConfig,
  input: { actionUrl: string }
): RenderedEmail {
  const subject = 'Reset your CSUN Career Center E-Badges password';
  const bodyHtml = `
    <p style="margin:0 0 12px 0;font-size:15px;line-height:1.55;">A password reset was requested for your staff account.</p>
    <p style="margin:0 0 12px 0;font-size:15px;line-height:1.55;">
      Use the button below to choose a new password. If you did not request this, you can ignore this email.
    </p>
    <p style="margin:0 0 12px 0;font-size:15px;line-height:1.55;">This link expires and can be used only once.</p>
  `;
  const html = layout({
    config,
    preheader: 'Reset your E-Badges staff password.',
    title: 'Password reset',
    bodyHtml,
    ctaLabel: 'Reset password',
    ctaUrl: input.actionUrl,
    footerNote:
      'You received this email because a password reset was requested for a staff account.'
  });
  const text = [
    'A password reset was requested for your CSUN Career Center E-Badges staff account.',
    '',
    `Reset password: ${input.actionUrl}`,
    '',
    'If you did not request this, you can ignore this email.',
    'California State University, Northridge — Career Center',
    'Do not forward this email.'
  ].join('\n');
  return { subject, html, text };
}
