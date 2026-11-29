import { isAttachableTarget } from '../../src/cdp/client';

const targetWith = (info: Record<string, unknown> | undefined) =>
  ({ _getTargetInfo: () => info }) as unknown as import('puppeteer-core').Target;

describe('isAttachableTarget', () => {
  it('skips page targets Chrome marks as disconnected (discarded tabs never auto-attach)', () => {
    expect(isAttachableTarget(targetWith({ type: 'page', subtype: 'disconnected', url: '', attached: false }))).toBe(false);
  });

  it('keeps ordinary pages, prerenders, frames and targets without target info', () => {
    expect(isAttachableTarget(targetWith({ type: 'page', url: 'https://example.com' }))).toBe(true);
    expect(isAttachableTarget(targetWith({ type: 'page', subtype: 'prerender' }))).toBe(true);
    expect(isAttachableTarget(targetWith({ type: 'iframe' }))).toBe(true);
    expect(isAttachableTarget({} as unknown as import('puppeteer-core').Target)).toBe(true);
  });
});
