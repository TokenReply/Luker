/**
 * Model id displayed in the API panel vs. the one stored in settings.
 *
 * For every chat completion source whose model id is a free-form text input,
 * that input is the source of truth: it is what the user typed or picked. The
 * two can drift apart — a stale cached bundle leaves the input handler unbound,
 * and a half-applied connection profile updates the field without updating
 * settings — and when they do, every request silently goes out under a model the
 * user never chose. Nothing in the UI says so; the failure surfaces as an opaque
 * upstream error instead.
 *
 * This module answers the one question the send path needs: is the panel showing
 * a different model than the one settings resolved to, and if so, which?
 */

/**
 * Reads back the model id the panel is currently showing for a source.
 * @param {string} selector CSS selector of the model text input for the active source.
 * @param {string} resolved Model id resolved out of settings.
 * @param {Document|{querySelector: Function}} [doc] Document to read from; defaults to the global one.
 * @returns {string} The displayed model id when it differs from `resolved`, otherwise an empty string.
 */
export function getDisplayedModelOverride(selector, resolved, doc = globalThis.document) {
    if (!selector || !doc || typeof doc.querySelector !== 'function') {
        return '';
    }

    let element = null;
    try {
        element = doc.querySelector(selector);
    } catch {
        // An invalid selector must never break sending a message.
        return '';
    }

    const displayed = String(element?.value ?? '').trim();
    if (!displayed) {
        // An empty field means "not configured here", not "send an empty model".
        return '';
    }

    return displayed === String(resolved ?? '').trim() ? '' : displayed;
}
