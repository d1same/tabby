import type { ServiceInstance, ServiceStack } from '@tabby/shared';

export const MAIL_STACK_ID = 'stack-mail';

export const DEFAULT_MAIL_STACK: ServiceStack = {
  id: MAIL_STACK_ID,
  name: 'Mail',
  iconKey: 'mail',
  accentColor: '#38BDF8',
  order: 0,
};

export const MAILBOX_PRESET_IDS = new Set(['gmail', 'microsoft-365', 'outlook', 'proton-mail']);

export function isMailboxService(svc: ServiceInstance): boolean {
  if (MAILBOX_PRESET_IDS.has(svc.presetId)) return true;
  if (svc.presetId === 'google-calendar' || svc.presetId === 'microsoft-365-admin' || svc.presetId === 'google-admin') {
    return false;
  }
  try {
    const host = new URL(svc.url).hostname.toLowerCase();
    return (
      host === 'mail.google.com' ||
      host === 'outlook.office.com' ||
      host === 'outlook.office365.com' ||
      host === 'outlook.cloud.microsoft' ||
      host === 'outlook.live.com' ||
      host === 'mail.proton.me'
    );
  } catch {
    return false;
  }
}

export function isMailStack(
  stackId: string | null | undefined,
  customStacks?: ServiceStack[],
  services?: ServiceInstance[]
): boolean {
  if (!stackId) return false;
  if (stackId === MAIL_STACK_ID) return true;
  const meta = customStacks?.find((st) => st.id === stackId);
  if (meta) {
    if (['mail', 'gmail', 'microsoft-365', 'outlook', 'admin'].includes(meta.iconKey)) return true;
    if (/\b(mail|o365|365|outlook|gmail|inbox|client|tenant|admin)\b/i.test(meta.name)) return true;
  }
  if (/\b(mail|o365|365|outlook|gmail|client)\b/i.test(stackId)) return true;
  if (services && services.length > 0) {
    const members = services.filter((s) => s.stackId === stackId);
    if (members.length > 0) {
      const mailCount = members.filter((s) => isMailboxService(s)).length;
      return mailCount * 2 >= members.length;
    }
  }
  return false;
}

export function slugifyStackId(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36);
  if (!slug) return '';
  return slug.startsWith('stack-') ? slug : `stack-${slug}`;
}

export function resolveStackMeta(stackId: string, customStacks?: ServiceStack[]): ServiceStack {
  const found = customStacks?.find((s) => s.id === stackId);
  if (found) return found;
  if (stackId === MAIL_STACK_ID) return DEFAULT_MAIL_STACK;
  const pretty = stackId
    .replace(/^stack-/, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
  return {
    id: stackId,
    name: pretty || 'Group',
    iconKey: 'mail',
    accentColor: '#38BDF8',
    order: 99,
  };
}

export function listAvailableStacks(services: ServiceInstance[], customStacks?: ServiceStack[]): ServiceStack[] {
  const byId = new Map<string, ServiceStack>();
  byId.set(MAIL_STACK_ID, DEFAULT_MAIL_STACK);
  for (const st of customStacks || []) {
    byId.set(st.id, st);
  }
  for (const svc of services) {
    if (svc.stackId && !byId.has(svc.stackId)) {
      byId.set(svc.stackId, resolveStackMeta(svc.stackId, customStacks));
    }
  }
  return Array.from(byId.values()).sort((a, b) => a.order - b.order);
}

export type SidebarEntry =
  | { kind: 'service'; id: string; service: ServiceInstance; order: number }
  | { kind: 'stack'; id: string; stack: ServiceStack; members: ServiceInstance[]; order: number };

export function buildSidebarEntries(
  visibleServices: ServiceInstance[],
  customStacks?: ServiceStack[]
): SidebarEntry[] {
  const sorted = [...visibleServices].sort((a, b) => a.order - b.order);
  const stackBuckets = new Map<string, ServiceInstance[]>();
  const entries: SidebarEntry[] = [];

  for (const svc of sorted) {
    if (svc.stackId) {
      const list = stackBuckets.get(svc.stackId);
      if (list) {
        list.push(svc);
      } else {
        stackBuckets.set(svc.stackId, [svc]);
      }
    } else {
      entries.push({ kind: 'service', id: svc.id, service: svc, order: svc.order });
    }
  }

  for (const [stackId, members] of stackBuckets.entries()) {
    const stack = resolveStackMeta(stackId, customStacks);
    const minOrder = Math.min(...members.map((m) => m.order));
    entries.push({
      kind: 'stack',
      id: stack.id,
      stack,
      members,
      order: minOrder,
    });
  }

  return entries.sort((a, b) => a.order - b.order);
}
