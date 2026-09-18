// Panel-vs-settings model drift: the field the user typed into wins.
//
// The regression this guards: on 2026-09-19 a Lorestage account had
// oai_settings.custom_model pinned to grok-4.3-high while the API panel showed
// gemini-3.8-flash-plus-free. Every request went out as grok-4.3-high, which had
// been dead upstream for hours, and the UI never said a word.

import { describe, expect, test } from '@jest/globals';

import { getDisplayedModelOverride } from '../public/scripts/model-display-sync.js';

/** Minimal document stub: one selector, one value. */
function docWith(selector, value) {
    return {
        querySelector(query) {
            return query === selector ? { value } : null;
        },
    };
}

describe('getDisplayedModelOverride', () => {
    const SELECTOR = '#custom_model_id';

    test('returns the displayed model when settings hold a different one', () => {
        const doc = docWith(SELECTOR, 'gemini-3.8-flash-plus-free');
        expect(getDisplayedModelOverride(SELECTOR, 'grok-4.3-high', doc)).toBe('gemini-3.8-flash-plus-free');
    });

    test('returns nothing when the panel agrees with settings', () => {
        const doc = docWith(SELECTOR, 'gemini-3.8-flash-plus-free');
        expect(getDisplayedModelOverride(SELECTOR, 'gemini-3.8-flash-plus-free', doc)).toBe('');
    });

    test('ignores surrounding whitespace on both sides', () => {
        const doc = docWith(SELECTOR, '  gemini-3.8-flash-plus-free  ');
        expect(getDisplayedModelOverride(SELECTOR, 'gemini-3.8-flash-plus-free', doc)).toBe('');
        expect(getDisplayedModelOverride(SELECTOR, '  grok-4.3-high ', doc)).toBe('gemini-3.8-flash-plus-free');
    });

    test('an empty field never overrides settings', () => {
        expect(getDisplayedModelOverride(SELECTOR, 'grok-4.3-high', docWith(SELECTOR, ''))).toBe('');
        expect(getDisplayedModelOverride(SELECTOR, 'grok-4.3-high', docWith(SELECTOR, '   '))).toBe('');
    });

    test('a missing field or unknown source leaves settings alone', () => {
        expect(getDisplayedModelOverride(SELECTOR, 'grok-4.3-high', docWith('#other_model_id', 'x'))).toBe('');
        expect(getDisplayedModelOverride('', 'grok-4.3-high', docWith(SELECTOR, 'x'))).toBe('');
        expect(getDisplayedModelOverride(SELECTOR, 'grok-4.3-high', null)).toBe('');
        expect(getDisplayedModelOverride(SELECTOR, 'grok-4.3-high', {})).toBe('');
    });

    test('a throwing querySelector cannot break the send path', () => {
        const doc = { querySelector() { throw new Error('bad selector'); } };
        expect(getDisplayedModelOverride(SELECTOR, 'grok-4.3-high', doc)).toBe('');
    });

    test('settings holding nothing yet still yields the displayed model', () => {
        const doc = docWith(SELECTOR, 'gemini-3.8-flash-plus-free');
        expect(getDisplayedModelOverride(SELECTOR, '', doc)).toBe('gemini-3.8-flash-plus-free');
        expect(getDisplayedModelOverride(SELECTOR, null, doc)).toBe('gemini-3.8-flash-plus-free');
        expect(getDisplayedModelOverride(SELECTOR, undefined, doc)).toBe('gemini-3.8-flash-plus-free');
    });
});
