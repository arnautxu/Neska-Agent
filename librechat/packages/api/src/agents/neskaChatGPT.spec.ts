import { resolveNeskaChatGPTRoute, NESKA_CHATGPT_ENDPOINT } from './neskaChatGPT';

const env = {
  NESKA_CHATGPT_OWNER_EMAIL: 'Owner@Example.com',
  NESKA_CHATGPT_MODEL_RAPID: 'gpt-fast',
  NESKA_CHATGPT_MODEL_INTELLIGENT: 'gpt-deep',
};

describe('resolveNeskaChatGPTRoute', () => {
  it('routes the owner to the ChatGPT endpoint with the mode model', () => {
    expect(
      resolveNeskaChatGPTRoute({
        spec: 'rapid',
        userEmail: ' owner@example.com ',
        modelParameters: { modelLabel: 'Neska', thinking: true, temperature: 1 },
        env,
      }),
    ).toEqual({
      endpoint: NESKA_CHATGPT_ENDPOINT,
      model: 'gpt-fast',
      model_parameters: { reasoning_effort: 'low', modelLabel: 'Neska' },
    });
    expect(
      resolveNeskaChatGPTRoute({ spec: 'intelligent', userEmail: 'owner@example.com', env }),
    ).toMatchObject({ model: 'gpt-deep', model_parameters: { reasoning_effort: 'high' } });
  });

  it('never routes anyone else', () => {
    expect(
      resolveNeskaChatGPTRoute({ spec: 'rapid', userEmail: 'someone@example.com', env }),
    ).toBeNull();
    expect(resolveNeskaChatGPTRoute({ spec: 'rapid', userEmail: undefined, env })).toBeNull();
    expect(resolveNeskaChatGPTRoute({ spec: 'rapid', userEmail: '', env })).toBeNull();
  });

  it('stays off without an owner, a known mode or a model', () => {
    expect(
      resolveNeskaChatGPTRoute({ spec: 'rapid', userEmail: 'owner@example.com', env: {} }),
    ).toBeNull();
    expect(
      resolveNeskaChatGPTRoute({
        spec: 'rapid',
        userEmail: '',
        env: { ...env, NESKA_CHATGPT_OWNER_EMAIL: '' },
      }),
    ).toBeNull();
    expect(
      resolveNeskaChatGPTRoute({ spec: 'other', userEmail: 'owner@example.com', env }),
    ).toBeNull();
    expect(
      resolveNeskaChatGPTRoute({
        spec: 'intelligent',
        userEmail: 'owner@example.com',
        env: { ...env, NESKA_CHATGPT_MODEL_INTELLIGENT: ' ' },
      }),
    ).toBeNull();
  });
});
