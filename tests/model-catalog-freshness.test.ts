import { describe, expect, it } from 'vitest';
import { catalogMissingModels } from '../src/renderer/pi/adapter';

/** R-model-05：run 上报了目录里没有的模型（扩展 registerProvider / pi 侧新发现）时必须重载目录。 */
const catalog = { providers: [{ id: 'ccr', models: [{ id: 'ccr-opus' }] }] } as any;

describe('catalogMissingModels', () => {
  it('is false when every reported model is already in the catalog', () => {
    expect(catalogMissingModels(catalog, [{ provider: 'ccr', id: 'ccr-opus' }])).toBe(false);
  });
  it('is true for a missing model, a missing provider, and an unloaded catalog', () => {
    expect(catalogMissingModels(catalog, [{ provider: 'ccr', id: 'ccr-sonnet' }])).toBe(true);
    expect(catalogMissingModels(catalog, [{ provider: 'ccr-project-x', id: 'ccr-opus' }])).toBe(true);
    expect(catalogMissingModels(undefined, [{ provider: 'ccr', id: 'ccr-opus' }])).toBe(true);
  });
  it('is false when the run reports no models yet (avoid reload storms)', () => {
    expect(catalogMissingModels(undefined, [])).toBe(false);
    expect(catalogMissingModels(catalog, [])).toBe(false);
  });
});
