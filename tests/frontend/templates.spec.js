import { test, expect } from '@playwright/test';

async function textColors(page) {
  return page.evaluate(() => {
    const root = window.row.shadowRoot;
    const color = (selector) => getComputedStyle(root.querySelector(selector)).color;
    return {
      primary: color('.info'), secondary: color('.secondary'), state: color('.state'),
      primaryOverride: root.querySelector('.info').style.color,
      secondaryOverride: root.querySelector('.secondary').style.color,
      stateOverride: root.querySelector('.state').style.color,
      iconColor: root.querySelector('state-badge').color,
      iconStyle: root.querySelector('state-badge').getAttribute('style'),
      secondaryDisplay: root.querySelector('state-display') ? color('state-display') : null,
    };
  });
}

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.evaluate(async () => {
    window.messages = [];
    window.visibility = [];
    window.makeHass = (state = 'off') => ({
      connected: true, language: 'en', locale: { language: 'en', time_format: '24', number_format: 'language' },
      config: { time_zone: 'UTC' }, user: { name: 'Tester' }, entities: {}, devices: {}, areas: {},
      states: { 'light.test': { entity_id: 'light.test', state, attributes: { friendly_name: 'Test', brightness: 128 } } },
      formatEntityState: (entity) => entity.state,
      localize: (key) => key === 'ui.card.update.installing' ? 'Installing' : key,
      connection: {
        connected: true,
        sendMessagePromise: async (message) => {
          window.messages.push(message);
          if (message.type === 'config/label_registry/list') {
            return [{ label_id: 'test_label', name: 'Test label', description: null }];
          }
          return message.type === 'repairs/list_issues' ? { issues: [] } : [];
        },
        addEventListener: () => {},
        subscribeEvents: async () => () => {},
        subscribeMessage: async (_callback, message) => {
          window.messages.push(message);
          return () => {};
        },
      },
    });
    const ha = document.createElement('home-assistant');
    ha.hass = window.makeHass();
    document.body.append(ha);
    await import('/row.js');
    window.templates = await import('/templates.js');
    window.mountRow = async (config, withHass = true) => {
      const row = document.createElement('nunjucks-entity-row');
      row.addEventListener('row-visibility-changed', (event) => window.visibility.push(event.detail.value));
      row.setConfig(config);
      if (withHass) row.hass = ha.hass;
      document.body.append(row);
      await row.updateComplete;
      window.row = row;
      return row;
    };
  });
});

test('native templates, nested YAML, JSON results, literal types and source immutability', async ({ page }) => {
  const result = await page.evaluate(() => {
    const source = {
      entity: 'light.test', name: [{ type: 'text', text: '{{ states(config.entity) }}' }],
      active: '{{ is_state(config.entity, "off") }}', state: '001.20', toggle: false,
      secondary: '["name", "{{ states(config.entity) }}"]',
      secondary_name: '{"type":"text","text":"{{ hass.user.name }}"}',
      tap_action: { action: 'perform-action', target: { entity_id: '{{ config.entity }}' }, data: { zero: 0, nil: null } },
      hold_action: '{"action":"{{ "more-info" }}"}',
      time_format: '{"type":"{{ "time" }}"}',
      button: '{{ hass.localize("ui.card.update.installing") }}',
      state_display: '{# comment only #}',
    };
    const before = JSON.stringify(source);
    const rendered = window.templates.renderConfiguration(window.makeHass(), source);
    return { rendered, unchanged: before === JSON.stringify(source), hasTemplates: window.templates.hasConfigurationTemplates(source) };
  });
  expect(result.unchanged).toBe(true);
  expect(result.hasTemplates).toBe(true);
  expect(result.rendered).toMatchObject({
    active: true, state: '001.20', toggle: false, name: [{ type: 'text', text: 'off' }],
    secondary: ['name', 'off'], secondary_name: { type: 'text', text: 'Tester' },
    tap_action: { target: { entity_id: 'light.test' }, data: { zero: 0, nil: null } },
    hold_action: { action: 'more-info' }, time_format: { type: 'time' }, button: 'Installing', state_display: '',
  });
});

test('failed fields retain previous valid values, recover and do not alter other options', async ({ page }) => {
  const result = await page.evaluate(() => {
    const errors = [];
    const render = (source, previous) => window.templates.renderConfiguration(window.makeHass(), source, previous, (key) => errors.push(key));
    const failed = render({ name: '{{ missing_function() }}', tap_action: "{{ \"{'action':'toggle'}\" }}", state: '{{ states("light.test") }}' }, { name: 'Last good' });
    const recovered = render({ name: '{{ "Recovered" }}', tap_action: `{ "action": "{{ 'toggle' }}" }` }, failed);
    return { failed, recovered, errors };
  });
  expect(result.failed).toEqual({ name: 'Last good', state: 'off' });
  expect(result.errors).toEqual(['name', 'tap_action']);
  expect(result.recovered).toEqual({ name: 'Recovered', tap_action: { action: 'toggle' } });
});

test('hass changes update visibility and nested action payloads before rendering', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const row = await window.mountRow({ entity: 'light.test', name: '{{ states(config.entity) }}',
      hidden: '{{ is_state(config.entity, "on") }}', tap_action: { action: 'perform-action', data: { state: '{{ states(config.entity) }}' } } });
    const before = row.shadowRoot.querySelector('.info').textContent.trim();
    row.hass = window.makeHass('on');
    await row.updateComplete;
    let action;
    row.addEventListener('hass-action', (event) => { action = event.detail; });
    row._infoActionHandler({ detail: { action: 'tap' } });
    return { before, after: row.shadowRoot.querySelector('.info').textContent.trim(),
      hidden: row.shadowRoot.querySelector('#wrapper').classList.contains('hidden'), visibility: window.visibility,
      action, messages: window.messages, cache: 'cardMod_template_cache' in window,
      oldElement: !!customElements.get('template-entity-row') };
  });
  expect(result.before).toBe('off');
  expect(result.after).toBe('on');
  expect(result.hidden).toBe(true);
  expect(result.visibility).toEqual([true, false]);
  expect(result.action.config.tap_action.data.state).toBe('on');
  expect(result.messages.some((message) => message.type === 'render_template')).toBe(false);
  expect(result.cache).toBe(false);
  expect(result.oldElement).toBe(false);
});

test('configuration replacement clears stale values and supports hass arriving later', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const row = await window.mountRow({ entity: 'light.test', name: '{{ "Old" }}' }, false);
    row.hass = window.makeHass();
    await row.updateComplete;
    const before = row.config.name;
    row.setConfig({ entity: 'light.test', name: '{{ missing_function() }}' });
    await row.updateComplete;
    let rejected = false;
    try { row.setConfig({ nested_templates: true }); } catch (error) { rejected = error.message.includes('standard Nunjucks'); }
    return { before, omitted: !Object.hasOwn(row.config, 'name'), visibility: window.visibility, rejected };
  });
  expect(result).toEqual({ before: 'Old', omitted: true, visibility: [true, true], rejected: true });
});

test('templates refresh when a lazily fetched registry arrives', async ({ page }) => {
  await page.evaluate(() => window.mountRow({ entity: 'light.test', name: '{{ label_name("test_label") }}' }));
  await expect.poll(() => page.evaluate(() => window.row.config.name)).toBe('Test label');
  const updates = await page.evaluate(async () => {
    const notify = async () => {
      const before = window.row.config;
      window.dispatchEvent(new Event('ha-nunjucks-registry-updated'));
      await window.row.updateComplete;
      return window.row.config !== before;
    };
    const connected = await notify();
    window.row.remove();
    const detached = await notify();
    document.body.append(window.row);
    const reconnected = await notify();
    window.row.setConfig({ name: 'Static' });
    await window.row.updateComplete;
    return { connected, detached, reconnected, static: await notify() };
  });
  expect(updates).toEqual({ connected: true, detached: false, reconnected: true, static: false });
});

test('minute refresh stops on disconnect, restarts once and is absent for static rows', async ({ page }) => {
  await page.clock.install();
  await page.evaluate(async () => {
    await window.mountRow({ entity: 'light.test', name: '{{ now().strftime("%H:%M") }}' });
    window.initialName = window.row.config.name;
  });
  await page.clock.fastForward(60_000);
  expect(await page.evaluate(() => window.row.config.name !== window.initialName)).toBe(true);
  await page.evaluate(() => {
    window.row.remove();
    window.detachedConfig = window.row.config;
  });
  await page.clock.fastForward(120_000);
  expect(await page.evaluate(() => window.row.config === window.detachedConfig && window.row._refreshTimer === undefined)).toBe(true);
  await page.evaluate(async () => { document.body.append(window.row); await window.row.updateComplete; window.reconnectedName = window.row.config.name; });
  await page.clock.fastForward(60_000);
  expect(await page.evaluate(() => window.row.config.name !== window.reconnectedName && window.row._refreshTimer !== undefined)).toBe(true);
  await page.evaluate(async () => { window.row.setConfig({ name: 'Static' }); await window.row.updateComplete; });
  expect(await page.evaluate(() => window.row._refreshTimer === undefined)).toBe(true);
});

test('text colors resolve tokens and CSS independently without changing icon or state', async ({ page }) => {
  await page.evaluate(async () => {
    const row = await window.mountRow({ entity: 'light.test', secondary: 'Details', color: 'blue' });
    row.style.cssText = 'color: rgb(10, 20, 30); --secondary-text-color: rgb(40, 50, 60); --amber-color: rgb(255, 193, 7); --accent-color: rgb(0, 128, 128)';
  });
  const defaults = await textColors(page);
  expect(defaults).toMatchObject({ primary: 'rgb(10, 20, 30)', secondary: 'rgb(40, 50, 60)', state: 'rgb(10, 20, 30)', iconColor: 'blue' });
  await page.evaluate(async () => {
    window.row.setConfig({ entity: 'light.test', secondary: 'Details', color: 'blue', primary_color: ' amber ' });
    await window.row.updateComplete;
  });
  expect(await textColors(page)).toEqual({ ...defaults, primary: 'rgb(255, 193, 7)', primaryOverride: 'var(--amber-color)' });
  await page.evaluate(async () => {
    window.row.setConfig({ entity: 'light.test', secondary: ['name'], color: 'blue', primary_color: '#123456', secondary_color: 'var(--accent-color)' });
    await window.row.updateComplete;
  });
  expect(await textColors(page)).toMatchObject({
    primary: 'rgb(18, 52, 86)', secondary: 'rgb(0, 128, 128)', secondaryDisplay: 'rgb(0, 128, 128)',
    state: defaults.state, iconColor: defaults.iconColor, iconStyle: defaults.iconStyle,
  });
  await page.evaluate(async () => {
    window.row.setConfig({ entity: 'light.test', secondary: 'Details', secondary_color: 'rgb(12, 34, 56)' });
    await window.row.updateComplete;
  });
  expect(await textColors(page)).toMatchObject({ primary: defaults.primary, primaryOverride: '', secondary: 'rgb(12, 34, 56)' });
});

test('default text color values clear previous overrides', async ({ page }) => {
  await page.evaluate(async () => {
    const row = await window.mountRow({ entity: 'light.test', secondary: 'Details' });
    row.style.cssText = 'color: rgb(10, 20, 30); --secondary-text-color: rgb(40, 50, 60)';
  });
  const defaults = await textColors(page);
  for (const value of [undefined, '', '   ', 'none']) {
    await page.evaluate(async (value) => {
      window.row.setConfig({ entity: 'light.test', secondary: 'Details', primary_color: 'pink', secondary_color: '#abcdef' });
      await window.row.updateComplete;
      window.row.setConfig({ entity: 'light.test', secondary: 'Details', primary_color: value, secondary_color: value });
      await window.row.updateComplete;
    }, value);
    expect(await textColors(page)).toEqual(defaults);
  }
});

test('color-only templates update on hass changes and minute refreshes', async ({ page }) => {
  await page.clock.install();
  await page.evaluate(async () => {
    const row = await window.mountRow({ entity: 'light.test', secondary: 'Details',
      primary_color: "{{ '#123456' if is_state(config.entity, 'off') else 'none' }}",
      secondary_color: "{{ '#abcdef' if is_state(config.entity, 'off') else '' }}" });
    row.style.cssText = 'color: rgb(10, 20, 30); --secondary-text-color: rgb(40, 50, 60)';
  });
  expect(await page.evaluate(() => window.row._refreshTimer !== undefined)).toBe(true);
  expect(await textColors(page)).toMatchObject({ primary: 'rgb(18, 52, 86)', secondary: 'rgb(171, 205, 239)' });
  await page.evaluate(async () => { window.row.hass = window.makeHass('on'); await window.row.updateComplete; });
  expect(await textColors(page)).toMatchObject({ primary: 'rgb(10, 20, 30)', secondary: 'rgb(40, 50, 60)', primaryOverride: '', secondaryOverride: '' });

  // Mutate the fixture without scheduling a Lit update; only the refresh timer can pick this up.
  await page.evaluate(() => { window.row.hass.states['light.test'].state = 'off'; });
  await page.clock.fastForward(60_000);
  expect(await textColors(page)).toMatchObject({ primary: 'rgb(18, 52, 86)', secondary: 'rgb(171, 205, 239)' });
  expect(await page.evaluate(() => ['primary_color', 'secondary_color'].every((key) =>
    window.templates.hasConfigurationTemplates({ [key]: '{{ now() }}' })))).toBe(true);
});

test('state text colors resolve tokens and CSS independently of activity and other colors', async ({ page }) => {
  await page.evaluate(async () => {
    const row = await window.mountRow({ entity: 'light.test', secondary: 'Details', color: 'blue',
      primary_color: '#123456', secondary_color: '#abcdef' });
    row.style.cssText = 'color: rgb(10, 20, 30); --amber-color: rgb(255, 193, 7); --accent-color: rgb(0, 128, 128)';
  });
  const defaults = await textColors(page);
  for (const state of ['off', 'on']) {
    for (const [value, expected] of [
      [' amber ', 'rgb(255, 193, 7)'], ['#654321', 'rgb(101, 67, 33)'],
      ['var(--accent-color)', 'rgb(0, 128, 128)'], ['rgb(12, 34, 56)', 'rgb(12, 34, 56)'],
    ]) {
      await page.evaluate(async ({ state, value }) => {
        window.row.setConfig({ entity: 'light.test', secondary: 'Details', color: 'blue',
          primary_color: '#123456', secondary_color: '#abcdef', state_color: value, state_display: 'Custom state' });
        window.row.hass = window.makeHass(state);
        await window.row.updateComplete;
      }, { state, value });
      const colors = await textColors(page);
      expect(colors.state).toBe(expected);
      expect({ ...colors, state: defaults.state, stateOverride: defaults.stateOverride }).toEqual(defaults);
      await expect(page.locator('nunjucks-entity-row .state')).toHaveText('Custom state');
    }
  }
});

test('default state colors clear overrides without changing icon defaults', async ({ page }) => {
  await page.evaluate(async () => {
    const row = await window.mountRow({ entity: 'light.test' });
    row.style.color = 'rgb(10, 20, 30)';
  });
  const defaults = await textColors(page);
  for (const value of [undefined, '', '   ', 'none']) {
    await page.evaluate(async (value) => {
      window.row.setConfig({ entity: 'light.test', state_color: '#abcdef' });
      await window.row.updateComplete;
      window.row.setConfig({ entity: 'light.test', state_color: value });
      await window.row.updateComplete;
    }, value);
    expect(await textColors(page)).toEqual(defaults);
  }
});

test('state-only color templates update on hass changes and minute refreshes', async ({ page }) => {
  await page.clock.install();
  await page.evaluate(async () => {
    const row = await window.mountRow({ entity: 'light.test',
      state_color: "{{ '#123456' if is_state(config.entity, 'off') else 'none' }}" });
    row.style.color = 'rgb(10, 20, 30)';
  });
  expect(await page.evaluate(() => window.row._refreshTimer !== undefined &&
    window.templates.hasConfigurationTemplates({ state_color: '{{ now() }}' }))).toBe(true);
  expect(await textColors(page)).toMatchObject({ state: 'rgb(18, 52, 86)', iconColor: 'state' });
  await page.evaluate(async () => { window.row.hass = window.makeHass('on'); await window.row.updateComplete; });
  expect(await textColors(page)).toMatchObject({ state: 'rgb(10, 20, 30)', stateOverride: '', iconColor: 'state' });
  await page.evaluate(() => { window.row.hass.states['light.test'].state = 'off'; });
  await page.clock.fastForward(60_000);
  expect(await textColors(page)).toMatchObject({ state: 'rgb(18, 52, 86)', iconColor: 'state' });
});

test('legacy state color booleans still control the icon and respect explicit color', async ({ page }) => {
  await page.evaluate(() => window.mountRow({ entity: 'light.test' }));
  for (const value of [true, false]) {
    for (const color of [undefined, 'blue']) {
      await page.evaluate(async ({ value, color }) => {
        window.row.setConfig({ entity: 'light.test', state_color: value, color });
        await window.row.updateComplete;
      }, { value, color });
      expect(await textColors(page)).toMatchObject({ stateOverride: '', iconColor: color ?? (value ? 'state' : 'none') });
    }
  }
});

test('state text colors do not style replacement toggles or buttons', async ({ page }) => {
  await page.evaluate(() => window.mountRow({ entity: 'light.test', state_color: '#123456' }));
  for (const control of [{ toggle: true }, { button: 'Press' }, {}]) {
    await page.evaluate(async (control) => {
      window.row.setConfig({ entity: 'light.test', state_color: '#123456', ...control });
      await window.row.updateComplete;
    }, control);
    expect((await textColors(page)).stateOverride).toBe(control.toggle || control.button ? '' : 'rgb(18, 52, 86)');
  }
});

test('time formats use the native state display for the state and secondary information', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const row = await window.mountRow({ entity: 'sensor.timestamp' }, false);
    row.hass = window.makeHass();
    row.hass.states['sensor.timestamp'] = {
      entity_id: 'sensor.timestamp', state: '2026-10-11T11:04:00+03:00',
      attributes: { device_class: 'timestamp' },
    };
    row.hass.states['sensor.secondary_timestamp'] = {
      entity_id: 'sensor.secondary_timestamp', state: '2026-10-10T11:04:00+03:00',
      attributes: { device_class: 'timestamp' },
    };
    const results = [];
    for (const format of ['relative', 'total', 'date', 'time', 'datetime', { type: 'datetime', style: 'short' }]) {
      row.setConfig({ entity: 'sensor.timestamp', time_format: format, secondary: ['state'],
        secondary_entity: 'sensor.secondary_timestamp', state_color: '#123456' });
      await row.updateComplete;
      const state = row.shadowRoot.querySelector('.state state-display');
      const secondary = row.shadowRoot.querySelector('.secondary state-display');
      results.push({ format: state.timeFormat, secondaryFormat: secondary.timeFormat,
        content: state.content, state: state.stateObj.state, secondaryState: secondary.stateObj.state,
        hass: state.hass === row.hass, color: getComputedStyle(state).color,
        rawState: row.hass.states['sensor.timestamp'].state });
    }
    return results;
  });
  for (const [index, format] of ['relative', 'total', 'date', 'time', 'datetime', { type: 'datetime', style: 'short' }].entries()) {
    expect(result[index]).toEqual({ format, secondaryFormat: format, content: 'state',
      state: '2026-10-11T11:04:00+03:00', secondaryState: '2026-10-10T11:04:00+03:00',
      hass: true, color: 'rgb(18, 52, 86)', rawState: '2026-10-11T11:04:00+03:00' });
  }
});

test('templated time formats and raw state overrides update on hass changes', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const row = await window.mountRow({ entity: 'light.test', active: true,
      state: '{{ states(config.entity) }}', time_format: { type: '{{ "relative" if is_state(config.entity, "off") else "date" }}' } });
    const read = () => {
      const state = row.shadowRoot.querySelector('.state state-display');
      return { format: state.timeFormat, content: state.content, state: state.stateObj.state };
    };
    const before = read();
    row.hass = window.makeHass('on');
    await row.updateComplete;
    return { before, after: read() };
  });
  expect(result).toEqual({
    before: { format: { type: 'relative' }, content: 'state', state: 'off' },
    after: { format: { type: 'date' }, content: 'state', state: 'on' },
  });
});

test('state display overrides and replacement controls take precedence over time formats', async ({ page }) => {
  const results = await page.evaluate(async () => {
    const row = await window.mountRow({ entity: 'light.test' });
    const results = [];
    for (const override of [{ state_display: 'Custom state' }, { state_display: '' }, { toggle: true }, { button: 'Press' }]) {
      row.setConfig({ entity: 'light.test', time_format: 'relative', ...override });
      await row.updateComplete;
      const state = row.shadowRoot.querySelector('.state');
      results.push({ nativeDisplay: !!state.querySelector('state-display'), text: state.textContent.trim(),
        toggle: !!state.querySelector('ha-entity-toggle'), button: !!state.querySelector('ha-button') });
    }
    return results;
  });
  expect(results).toEqual([
    { nativeDisplay: false, text: 'Custom state', toggle: false, button: false },
    { nativeDisplay: false, text: '', toggle: false, button: false },
    { nativeDisplay: false, text: '', toggle: true, button: false },
    { nativeDisplay: false, text: 'Press', toggle: false, button: true },
  ]);
});

test('omitting or clearing time_format restores the default state display', async ({ page }) => {
  const results = await page.evaluate(async () => {
    const row = await window.mountRow({ entity: 'light.test' });
    row.hass.formatEntityState = (entity) => `Localized ${entity.state}`;
    const results = [];
    for (const override of [{}, { state: 'Raw' }, { time_format: 'relative' }, {}, { time_format: null }]) {
      row.setConfig({ entity: 'light.test', ...override });
      await row.updateComplete;
      const state = row.shadowRoot.querySelector('.state');
      results.push({ nativeDisplay: !!state.querySelector('state-display'), text: state.textContent.trim() });
    }
    return results;
  });
  expect(results).toEqual([
    { nativeDisplay: false, text: 'Localized off' },
    { nativeDisplay: false, text: 'Raw' },
    { nativeDisplay: true, text: '' },
    { nativeDisplay: false, text: 'Localized off' },
    { nativeDisplay: false, text: 'Localized off' },
  ]);
});

async function progressState(page) {
  return page.evaluate(() => {
    const root = window.row.shadowRoot;
    const bar = root.querySelector('.secondary .progress-bar');
    const spinner = root.querySelector('.state .progress-spinner');
    const style = (element, selector) => element && getComputedStyle(element.querySelector(selector) ?? element);
    return {
      bar: bar ? {
        value: bar.getAttribute('aria-valuenow'), width: root.querySelector('.progress-fill').style.width,
        color: style(bar, '.progress-fill').backgroundColor,
      } : null,
      spinner: spinner ? { color: getComputedStyle(spinner.querySelector('circle')).stroke } : null,
      secondaryText: root.querySelector('.secondary').textContent.trim(),
      stateText: root.querySelector('.state').textContent.trim(),
      toggle: !!root.querySelector('ha-entity-toggle'), button: !!root.querySelector('ha-button'),
    };
  });
}

test('secondary progress replaces the secondary line, clamps values and falls back for non-numbers', async ({ page }) => {
  await page.evaluate(async () => {
    const row = await window.mountRow({ entity: 'light.test', secondary: 'Details' });
    row.style.cssText = '--primary-color: rgb(1, 2, 3); --amber-color: rgb(255, 193, 7)';
  });
  expect(await progressState(page)).toMatchObject({ bar: null, secondaryText: 'Details' });
  for (const [value, expected] of [[42, '42'], ['12.5', '12.5'], ['-10', '0'], [150, '100'], [' 70 % ', '70']]) {
    await page.evaluate(async (value) => {
      window.row.setConfig({ entity: 'light.test', secondary: 'Details', secondary_progress: value });
      await window.row.updateComplete;
    }, value);
    expect(await progressState(page)).toMatchObject({
      bar: { value: expected, width: `${expected}%`, color: 'rgb(1, 2, 3)' }, secondaryText: '' });
  }
  for (const value of [undefined, '', '   ', 'abc', null, true, false]) {
    await page.evaluate(async (value) => {
      window.row.setConfig({ entity: 'light.test', secondary: 'Details', secondary_progress: value });
      await window.row.updateComplete;
    }, value);
    expect(await progressState(page)).toMatchObject({ bar: null, secondaryText: 'Details' });
  }
  await page.evaluate(async () => {
    window.row.setConfig({ entity: 'light.test', secondary_progress: 10, secondary_progress_color: ' amber ' });
    await window.row.updateComplete;
  });
  expect((await progressState(page)).bar.color).toBe('rgb(255, 193, 7)');
  await page.evaluate(async () => {
    window.row.setConfig({ entity: 'light.test', secondary_progress: 10, secondary_progress_color: 'none' });
    await window.row.updateComplete;
  });
  expect((await progressState(page)).bar.color).toBe('rgb(1, 2, 3)');
});

test('state progress spinner replaces the state, toggles and buttons and uses its color', async ({ page }) => {
  await page.evaluate(async () => {
    const row = await window.mountRow({ entity: 'light.test', state_display: 'Custom state' });
    row.style.cssText = '--primary-color: rgb(1, 2, 3); --amber-color: rgb(255, 193, 7)';
  });
  expect(await progressState(page)).toMatchObject({ spinner: null, stateText: 'Custom state' });
  for (const control of [{}, { toggle: true }, { button: 'Press' }]) {
    for (const [value, shown] of [[true, true], ['true', true], [false, false], ['', false], [undefined, false]]) {
      await page.evaluate(async ({ control, value }) => {
        window.row.setConfig({ entity: 'light.test', state_display: 'Custom state', state_progress: value, ...control });
        await window.row.updateComplete;
      }, { control, value });
      const state = await progressState(page);
      expect(!!state.spinner).toBe(shown);
      expect(state.toggle).toBe(!shown && !!control.toggle);
      expect(state.button).toBe(!shown && !!control.button);
      if (!control.toggle && !control.button) expect(state.stateText).toBe(shown ? '' : 'Custom state');
    }
  }
  await page.evaluate(async () => {
    window.row.setConfig({ entity: 'light.test', state_progress: true });
    await window.row.updateComplete;
  });
  expect((await progressState(page)).spinner.color).toBe('rgb(1, 2, 3)');
  await page.evaluate(async () => {
    window.row.setConfig({ entity: 'light.test', state_progress: true, state_progress_color: 'amber' });
    await window.row.updateComplete;
  });
  expect((await progressState(page)).spinner.color).toBe('rgb(255, 193, 7)');
});

test('progress templates update on hass changes and minute refreshes', async ({ page }) => {
  await page.clock.install();
  await page.evaluate(async () => {
    const row = await window.mountRow({ entity: 'light.test',
      state_progress: "{{ is_state(config.entity, 'on') }}",
      state_progress_color: "{{ 'amber' if is_state(config.entity, 'on') else 'none' }}",
      secondary_progress: "{{ (state_attr(config.entity, 'brightness') / 255 * 100) | round }}",
      secondary_progress_color: "{{ '#123456' if is_state(config.entity, 'on') else 'none' }}" });
    row.style.cssText = '--primary-color: rgb(1, 2, 3); --amber-color: rgb(255, 193, 7)';
  });
  expect(await page.evaluate(() => window.row._refreshTimer !== undefined &&
    ['state_progress', 'state_progress_color', 'secondary_progress', 'secondary_progress_color'].every((key) =>
      window.templates.hasConfigurationTemplates({ [key]: '{{ now() }}' })))).toBe(true);
  expect(await progressState(page)).toMatchObject({ spinner: null, bar: { value: '50', color: 'rgb(1, 2, 3)' } });
  await page.evaluate(async () => { window.row.hass = window.makeHass('on'); await window.row.updateComplete; });
  expect(await progressState(page)).toMatchObject({ spinner: { color: 'rgb(255, 193, 7)' }, bar: { value: '50', color: 'rgb(18, 52, 86)' } });
  await page.evaluate(() => { window.row.hass.states['light.test'].attributes.brightness = 255; });
  await page.clock.fastForward(60_000);
  expect((await progressState(page)).bar.value).toBe('100');
});

test('progress bar and spinner keep the row height of a standard row', async ({ page }) => {
  const heights = await page.evaluate(async () => {
    const row = await window.mountRow({ entity: 'light.test' });
    row.style.cssText = 'display: block; width: 300px; font-size: 14px; line-height: 20px';
    const heights = {};
    for (const [key, config] of Object.entries({
      plain: {}, secondary: { secondary: 'Details' },
      progress: { secondary_progress: 40, state_progress: true },
      both: { secondary: 'Details', secondary_progress: 40, state_progress: true },
    })) {
      row.setConfig({ entity: 'light.test', ...config });
      await row.updateComplete;
      heights[key] = row.shadowRoot.querySelector('#wrapper').getBoundingClientRect().height;
      if (config.secondary_progress !== undefined) {
        heights[`${key}Secondary`] = row.shadowRoot.querySelector('.secondary').getBoundingClientRect().height;
      }
    }
    return heights;
  });
  expect(heights.progress).toBe(heights.secondary);
  expect(heights.both).toBe(heights.secondary);
  expect(heights.plain).toBe(heights.secondary);
  expect(heights.progressSecondary).toBe(20);
});

test('taps on the progress bar use the secondary action entity', async ({ page }) => {
  const entity = await page.evaluate(async () => {
    const row = await window.mountRow({ entity: 'light.test', secondary_action_entity: 'sensor.other',
      secondary_progress: 30, tap_action: { action: 'more-info' } });
    let action;
    row.addEventListener('hass-action', (event) => { action = event.detail; });
    row._infoActionListener({ target: row.shadowRoot.querySelector('.progress-fill') });
    row._infoActionHandler({ detail: { action: 'tap' } });
    return action.config.entity;
  });
  expect(entity).toBe('sensor.other');
});

test('button_appearance sets the button style and falls back to plain', async ({ page }) => {
  const results = await page.evaluate(async () => {
    const row = await window.mountRow({ entity: 'light.test', button: 'Press' });
    const results = [];
    for (const appearance of [undefined, 'filled', ' Outlined ', 'accent', 'bogus', "{{ 'filled' if is_state('light.test', 'off') else 'plain' }}"]) {
      row.setConfig({ entity: 'light.test', button: 'Press', button_appearance: appearance });
      await row.updateComplete;
      results.push(row.shadowRoot.querySelector('.state > ha-button').getAttribute('appearance'));
    }
    return results;
  });
  expect(results).toEqual(['plain', 'filled', 'outlined', 'accent', 'plain', 'filled']);
});

test('button size uses the size name the installed ha-button supports', async ({ page }) => {
  const sizes = await page.evaluate(async () => {
    const row = await window.mountRow({ entity: 'light.test', button: 'Press' });
    const size = () => row.shadowRoot.querySelector('.state > ha-button').getAttribute('size');
    const before = size();
    customElements.define('ha-button', class extends HTMLElement {
      static styles = [{ cssText: ':host([size="small"]) .button { height: 32px; }' }];
    });
    row.setConfig({ entity: 'light.test', button: 'Press again' });
    await row.updateComplete;
    return { before, legacy: size() };
  });
  expect(sizes).toEqual({ before: 's', legacy: 'small' });
});
