export type EmailPurpose = 'staff_invite' | 'staff_invite_resend' | 'password_recovery';

export type EmailDeliveryDecision =
  | { mode: 'disabled'; reason: string }
  | { mode: 'test'; reason: string }
  | { mode: 'brevo'; reason: string };

export type EmailDeliveryResult = {
  ok: boolean;
  skipped: boolean;
  delivered: boolean;
  transport: 'none' | 'test' | 'brevo';
  reason?: string;
  messageId?: string;
  /** Safe for logs/audit — never includes auth links or raw provider bodies. */
  detail?: string;
};

export type RenderedEmail = {
  subject: string;
  html: string;
  text: string;
};

export type OutboundEmail = RenderedEmail & {
  to: string;
  purpose: EmailPurpose;
  dedupeKey: string;
};

export type EmailTransport = {
  name: 'test' | 'brevo';
  send(message: {
    to: string;
    subject: string;
    html: string;
    text: string;
    senderName: string;
    senderEmail: string;
  }): Promise<{ messageId?: string }>;
};
