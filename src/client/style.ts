/**
 * The only stylesheet this plugin owns, injected as one `<style data-plugin>`
 * element so the client module system attributes it to this package and removes
 * it with the plugin.
 *
 * Every colour, radius and focus ring comes from the shell's `--dsw-*` tokens:
 * the panel follows light/dark and any theme pack without a second palette here.
 * @module dsh-x-studio/client/style
 */

/** Marker attribute the client module system uses to own and later remove the element. */
const OWNED_BY = 'dsh-x-studio'

export const STYLES = `
.xst-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-family: var(--dsw-font-family);
}

.xst-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
  flex: 0 0 auto;
}

.xst-title {
  display: flex;
  align-items: baseline;
  gap: 8px;
  font-size: 15px;
  font-weight: 600;
  line-height: 1.4;
  min-width: 0;
}

.xst-subtitle {
  font-size: 12px;
  font-weight: 400;
  color: var(--dsw-alias-label-tertiary);
}

.xst-head-grow { flex: 1 1 auto; min-width: 0; }

.xst-chips {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.xst-account {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 220px;
  padding: 2px 8px 2px 2px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-lg);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: var(--dsw-font-xs-13);
  cursor: pointer;
}

.xst-account:hover { background: var(--dsw-alias-interactive-bg-hover); }

.xst-account-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.xst-avatar {
  width: 20px;
  height: 20px;
  border-radius: 50%;
  flex: 0 0 auto;
  background: var(--dsw-alias-bg-layer-3);
  object-fit: cover;
}

.xst-avatar-fallback {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 10px;
  font-weight: 600;
  color: var(--dsw-alias-label-secondary);
}

.xst-filters {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 16px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  flex: 0 0 auto;
}

.xst-filters-grow { flex: 1 1 auto; }

.xst-banner {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin: 8px 16px 0;
  padding: 8px 10px;
  border: 1px solid var(--dsw-alias-state-warn-tertiary);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-state-warn-label);
  font-size: 12px;
  line-height: 1.5;
}

.xst-banner-error {
  border-color: var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-label-secondary);
}

.xst-banner-text { flex: 1 1 auto; min-width: 0; }

.xst-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 8px 16px 16px;
  scrollbar-color: var(--dsw-alias-scrollbar-bg-l2) transparent;
}

.xst-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  list-style: none;
  margin: 0;
  padding: 0;
}

.xst-card {
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.xst-card:hover { border-color: var(--dsw-alias-border-l3); }

.xst-card-failed { border-color: var(--dsw-alias-state-error-primary); }

.xst-card-head {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
}

.xst-card-grow { flex: 1 1 auto; min-width: 0; }

.xst-card-time { white-space: nowrap; }

.xst-summary {
  margin: 0;
  font-size: 13px;
  line-height: 1.55;
  color: var(--dsw-alias-label-primary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.xst-mono {
  font-family: var(--dsw-font-markdown-code-block);
  font-size: 12px;
}

.xst-ids {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.xst-id-link {
  appearance: none;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-link);
  font: inherit;
  font-size: 11px;
  line-height: 1.4;
  padding: 1px 6px;
  cursor: pointer;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.xst-id-link:hover { background: var(--dsw-alias-interactive-bg-hover); }

.xst-more {
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
}

.xst-err {
  display: flex;
  align-items: baseline;
  gap: 6px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
  overflow-wrap: anywhere;
}

.xst-err-code {
  font-family: var(--dsw-font-markdown-code-block);
  font-size: 11px;
  color: var(--dsw-alias-label-error);
}

.xst-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  text-align: center;
  padding: 48px 24px;
  color: var(--dsw-alias-label-secondary);
}

.xst-empty-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}

.xst-empty-body {
  font-size: 12px;
  line-height: 1.6;
  max-width: 44ch;
  margin: 0;
  color: var(--dsw-alias-label-tertiary);
}

.xst-skeleton {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.xst-skel-row {
  height: 58px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-md);
  background: linear-gradient(
    90deg,
    var(--dsw-alias-bg-layer-1) 0%,
    var(--dsw-alias-bg-layer-3) 50%,
    var(--dsw-alias-bg-layer-1) 100%
  );
  background-size: 200% 100%;
  animation: xst-shimmer 1.4s ease-in-out infinite;
}

@keyframes xst-shimmer {
  from { background-position: 200% 0; }
  to { background-position: -200% 0; }
}

@media (prefers-reduced-motion: reduce) {
  .xst-skel-row { animation: none; }
}

.xst-foot {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  padding: 8px 16px;
  border-top: 1px solid var(--dsw-alias-border-l2);
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
}

.xst-foot-grow { flex: 1 1 auto; }

/* A record that is gone should read as a fact, not as an alarm. */
.xst-foot-warn { color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }

/* The armed pull: the one line that stands between a click and a bill. */
.xst-armed {
  margin: 0 16px;
  padding: 6px 10px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-surface-quaternary);
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
}

/* The authorization page, kept as a link so a blocked popup costs one press. */
.xst-linkbutton {
  display: inline-flex;
  align-items: center;
  padding: 4px 12px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2);
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  text-decoration: none;
}

.xst-linkbutton:hover { background: var(--dsw-alias-surface-quaternary); }

.xst-card-settings {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 4px 0 8px;
}

.xst-settings-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.xst-settings-title {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
}

.xst-settings-desc {
  margin: 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--dsw-alias-label-tertiary);
}

.xst-fieldset {
  display: flex;
  flex-direction: column;
  gap: 10px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-md);
  padding: 10px 12px 12px;
  margin: 0;
}

.xst-legend {
  padding: 0 4px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.02em;
  text-transform: uppercase;
  color: var(--dsw-alias-label-tertiary);
}

.xst-switch-row {
  display: flex;
  align-items: flex-start;
  gap: 10px;
}

.xst-switch-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.xst-switch-label {
  font-size: 13px;
  color: var(--dsw-alias-label-primary);
}

.xst-switch-hint {
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-label-tertiary);
}

.xst-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.xst-muted { color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 1.5; }

.xst-hazard {
  border-left: 2px solid var(--dsw-alias-state-warn-primary);
  padding-left: 8px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--dsw-alias-label-secondary);
}

.xst-price-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}

.xst-price-table th,
.xst-price-table td {
  text-align: left;
  padding: 3px 0;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  font-weight: 400;
  color: var(--dsw-alias-label-secondary);
}

.xst-price-table td:last-child,
.xst-price-table th:last-child {
  text-align: right;
  font-family: var(--dsw-font-markdown-code-block);
  color: var(--dsw-alias-label-primary);
  white-space: nowrap;
}

.xst-sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
`

/**
 * Install the stylesheet once, attributed to this package.
 * @returns the disposer that removes the element again.
 */
export function installStyles(): () => void {
  if (typeof document === 'undefined') return () => {}
  const element = document.createElement('style')
  element.setAttribute('data-plugin', OWNED_BY)
  element.textContent = STYLES
  document.head.append(element)
  return () => {
    element.remove()
  }
}
