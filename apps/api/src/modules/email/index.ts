export {
  createAndDeliverStaffInvitation,
  generateAndDeliverPasswordRecovery
} from './auth-mail.js';
export { clearEmailDedupe, markSent, wasRecentlySent } from './dedupe.js';
export { buildAuthActionUrl, redactAuthLinks } from './links.js';
export { isTestInboxAllowed, resolveEmailDelivery, willAttemptEmailDelivery } from './policy.js';
export { renderPasswordRecoveryEmail, renderStaffInvitationEmail } from './render.js';
export { sendTransactionalEmail } from './send.js';
export {
  buildBrevoSendPayload,
  clearTestMailbox,
  createBrevoTransport,
  createTestTransport,
  getTestMailbox
} from './transport.js';
export type {
  EmailDeliveryDecision,
  EmailDeliveryResult,
  EmailPurpose,
  EmailTransport,
  OutboundEmail,
  RenderedEmail
} from './types.js';
