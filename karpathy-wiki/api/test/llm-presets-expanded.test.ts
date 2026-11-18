// T06054：LLM 预设集中清单的结构与兼容性锁。
// 预设扩到多家厂商后，最容易回归的不是 UI，而是清单本身：key 重复、字段缺失、
// 旧 key 被顺手改名（会让用户已保存的 BYOK 槽位失配）。本文件只读配置，零外呼。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = path.dirname(fileURLToPath(import.meta.url));
const PRESETS_PATH = path.resolve(SRC, '../llm-presets.json');

interface Preset {
  key: string;
  label: string;
  description?: string;
  provider: string;
  baseUrl: string;
  model: string;
  apiKeyRef: string;
  apiKeyUrl: string;
  vision?: boolean;
}

const presets = JSON.parse(readFileSync(PRESETS_PATH, 'utf8')) as Preset[];

describe('llm-presets.json（T06054 扩充）', () => {
  it('清单数量显著扩充，但旧预设 key 全部保留（存量 BYOK 槽位不失配）', () => {
    expect(Array.isArray(presets)).toBe(true);
    expect(presets.length).toBeGreaterThanOrEqual(15);
    const keys = new Set(presets.map((p) => p.key));
    for (const legacy of ['openai', 'deepseek', 'glm', 'qwen', 'moonshot', 'doubao', 'ollama', 'agnes']) {
      expect(keys.has(legacy), `旧预设 ${legacy} 不得删除或改名`).toBe(true);
    }
  });

  it('新增预设覆盖多家厂商且 key 唯一', () => {
    const keys = presets.map((p) => p.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toEqual(expect.arrayContaining([
      'siliconflow', 'openrouter', 'gemini', 'minimax', 'hunyuan', 'xfyun', 'xai',
    ]));
  });

  it('每一项都有可渲染、可发起调用的必填字段', () => {
    for (const p of presets) {
      expect(p.key.trim(), 'key 不能为空').not.toBe('');
      expect(p.label.trim(), `${p.key} label 不能为空`).not.toBe('');
      expect(p.description?.trim(), `${p.key} description 建议填写`).toBeTruthy();
      expect(p.provider.trim(), `${p.key} provider 不能为空`).not.toBe('');
      expect(p.baseUrl.trim(), `${p.key} baseUrl 不能为空`).not.toBe('');
      expect(p.model.trim(), `${p.key} model 不能为空`).not.toBe('');
      expect(p.apiKeyRef.trim(), `${p.key} apiKeyRef 不能为空`).not.toBe('');
      // 本地 Ollama 允许 http://localhost；其余必须是 https，避免明文把 Key 发到公网
      if (p.key !== 'ollama') expect(p.baseUrl).toMatch(/^https:\/\//);
    }
  });

  it('默认首个预设定为 OpenAI（与扩展前一致，auto 模式选择顺序不变）', () => {
    expect(presets[0]?.key).toBe('openai');
  });
});
