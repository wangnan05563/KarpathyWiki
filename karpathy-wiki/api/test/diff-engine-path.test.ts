// T06055 回归：差异抽屉的真实页面路径含中文括号/空格时曾统一返回 HTTP 400。
// 这里锁结构性的路径穿越防护，而不是字符白名单。
import { describe, expect, it } from 'vitest';
import { isValidVaultPath } from '../src/data-clean/diff-engine';

describe('isValidVaultPath（差异抽屉路径校验）', () => {
  it('允许自然语言文件名：中文、中文括号、英文括号、空格、点号与连字符', () => {
    expect(isValidVaultPath('concepts/中国票据业务系统直连接口规范（通用信息分册）.md')).toBe(true);
    expect(isValidVaultPath('concepts/上海票据交易所 (Shanghai Commercial Paper Exchange).md')).toBe(true);
    expect(isValidVaultPath('concepts/DFB001 银行账户查询申请报文.md')).toBe(true);
    expect(isValidVaultPath('entities/hundsun-ticket-platform-v5.0.md')).toBe(true);
  });

  it('仍然拒绝路径穿越、绝对路径、反斜杠、非 .md 与控制字符', () => {
    expect(isValidVaultPath('../secrets.md')).toBe(false);
    expect(isValidVaultPath('concepts/../../secrets.md')).toBe(false);
    expect(isValidVaultPath('/concepts/a.md')).toBe(false);
    expect(isValidVaultPath('concepts\\a.md')).toBe(false);
    expect(isValidVaultPath('concepts/a.txt')).toBe(false);
    expect(isValidVaultPath('concepts/a.md\n.md')).toBe(false);
    expect(isValidVaultPath('C:/vault/concepts/a.md')).toBe(false);
  });
});
