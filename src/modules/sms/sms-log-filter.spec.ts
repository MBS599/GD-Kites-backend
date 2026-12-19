import { logWhere } from './sms.controller';

describe('WhatsApp log filters', () => {
  it('no filters: everything', () => {
    expect(logWhere({})).toEqual({});
    expect(logWhere({ q: '   ' })).toEqual({});
  });

  it('failed covers send failures and WhatsApp failure receipts', () => {
    expect(logWhere({ status: 'failed' })).toEqual({ AND: [{ OR: [{ status: 'FAILED' }, { deliveryStatus: 'failed' }] }] });
  });

  it('a number is matched on its last 10 digits, whatever the spacing', () => {
    expect(logWhere({ q: '+91 98765 43210' })).toEqual({ AND: [{ to: { contains: '9876543210' } }] });
    expect(logWhere({ q: '98765' })).toEqual({ AND: [{ to: { contains: '98765' } }] });
  });

  it('words search the message text; filters combine', () => {
    expect(logWhere({ status: 'read', event: 'orderBill', q: 'GD1037 bill' })).toEqual({
      AND: [
        { status: 'SENT', deliveryStatus: 'read' },
        { event: 'orderBill' },
        { body: { contains: 'GD1037 bill', mode: 'insensitive' } },
      ],
    });
  });
});
