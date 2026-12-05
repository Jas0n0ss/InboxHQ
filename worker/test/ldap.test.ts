import { describe, expect, it } from 'vitest';
import { encodeBindRequest, parseBindResult, parseTlv } from '../src/lib/ldap';

// LDAPMessage { messageID 1, BindResponse { resultCode, matchedDN, diagnosticMessage } }
function bindResponse(resultCode: number): Uint8Array {
  const response = [0x61, 0x07, 0x0a, 0x01, resultCode, 0x04, 0x00, 0x04, 0x00];
  return new Uint8Array([0x30, 0x0c, 0x02, 0x01, 0x01, ...response]);
}

describe('LDAP BER', () => {
  it('BindRequest 是 LDAPMessage 包住的 application 0', () => {
    const bytes = encodeBindRequest(1, 'uid=alice,dc=example,dc=com', 'secret');
    expect(bytes[0]).toBe(0x30);
    const message = parseTlv(bytes, 0);
    const messageId = parseTlv(bytes, message.valueStart);
    expect(messageId.tag).toBe(0x02);
    const bind = parseTlv(bytes, messageId.end);
    expect(bind.tag).toBe(0x60);
    const text = Buffer.from(bytes).toString('latin1');
    expect(text).toContain('uid=alice,dc=example,dc=com');
    expect(text).toContain('secret');
  });

  it('解析成功与凭据错误的 BindResponse', () => {
    expect(parseBindResult(bindResponse(0))).toBe(0);
    expect(parseBindResult(bindResponse(49))).toBe(49);
  });

  it('数据不完整时返回 null 而不是抛错', () => {
    expect(parseBindResult(new Uint8Array([0x30]))).toBeNull();
    expect(parseBindResult(new Uint8Array())).toBeNull();
  });
});
