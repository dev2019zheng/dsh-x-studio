/**
 * The settings section card: everything the user has to decide, in the shell's
 * own form chrome.
 *
 * The card edits the plugin's Host configuration through the shared
 * `configForms` service (never a private form) and drives connect/disconnect
 * through the same controller the timeline panel renders, so both seats agree
 * without a reload. Copy is dictionary-driven; visuals are the shell's tokens and
 * primitives, with no local design system.
 * @module dsh-x-studio/client/Settings
 */

import { useCallback, useMemo, useSyncExternalStore } from 'react'
import {
  Button,
  IconLoadingOutlineRegular,
  SettingsValueField,
  Switch,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { ConnectionState, PricingUnit, XStudioConfig } from './contract.ts'
import { DEFAULT_PRICES, LOCALE_NAMESPACE, PRICE_FIELD, count, epochOf, usd } from './contract.ts'
import type { PanelActions, PanelController, PanelSnapshot } from './controller.ts'
import type { XStudioKey } from './locales.ts'

/** What the settings card injects. */
export interface SettingsFace {
  hooks: { panel: PanelController }
  actions: PanelActions
  /** The Host's configuration form for this plugin's namespace. */
  form: ConfigForm<XStudioConfig>
}

/** Props the renderer hands the settings section. */
export type SettingsProps = PropsRuntime<'settings.section'>
  & InjectFace<SettingsFace>
  & PropsLocale<typeof LOCALE_NAMESPACE>

/** Dictionary of this namespace, as the bound translate function speaks it. */
type T = (key: XStudioKey, params?: Record<string, unknown>) => string

/** Unit rows of the price table, in display order. */
const PRICE_ROWS: readonly PricingUnit[] = [
  'owned_post_read',
  'post_read',
  'user_read',
  'post_create',
  'post_create_with_url',
  'post_delete',
  'media_metadata',
]

/** Tone for each authorization state. */
const STATUS_TONE = {
  disconnected: 'outline',
  pending: 'warning',
  connected: 'success',
  expired: 'danger',
} as const

/**
 * Subscribe one component to a config form's snapshot.
 * @param form - the injected shared form.
 * @returns the latest snapshot.
 */
function useForm<TValue>(form: ConfigForm<TValue>): ConfigFormSnapshot<TValue> {
  const subscribe = useCallback((listener: () => void) => form.subscribe(listener), [form])
  const read = useCallback(() => form.getSnapshot(), [form])
  return useSyncExternalStore(subscribe, read, read)
}

/**
 * The one-line sentence under the status badge.
 * @param connection - current authorization state.
 * @param t - bound translate function.
 * @returns the localized detail.
 */
function statusDetail(connection: ConnectionState, t: T): string {
  if (connection.status === 'disconnected') return t(`settings.reason.${connection.reason}`)
  if (connection.status === 'expired') return t(`settings.reason.${connection.reason}`)
  if (connection.status === 'connected') {
    const at = connection.token.expires_at
    if (at === undefined) return t('settings.noRefreshToken')
    const ms = epochOf(at)
    return t('settings.expiresAt', { at: ms === null ? at : new Date(ms).toLocaleString() })
  }
  return t('settings.waitingHint')
}

/** The only configuration keys this card edits; credentials are not among them. */
const EDITABLE_FIELDS = ['client_id', 'callback_port', 'mock', 'post_approval', 'cost_confirm'] as const

/**
 * Render the settings section.
 * @param props - renderer props plus the injected form and controller.
 * @returns the card.
 */
export function Settings({ usePanel, actions, form, t }: SettingsProps) {
  const snapshot: PanelSnapshot = usePanel((value: PanelSnapshot) => value)
  const config = useForm(form)
  const copy = t as T
  const values = config.value
  const user = (config.user ?? {}) as Partial<Record<keyof XStudioConfig, unknown>>
  const readOnly = !config.writable || config.status !== 'ready'
  const connection = snapshot.connection
  const status: ConnectionState['status'] = connection?.status ?? 'disconnected'
  const busy = snapshot.busy
  const prices = values?.pricing
  const cap = prices?.monthly_post_read_cap ?? DEFAULT_PRICES.monthly_post_read_cap
  const priceRows = useMemo(
    () => PRICE_ROWS.map((unit) => ({ unit, label: copy(`settings.unit.${unit}`), value: `$${usd(prices?.[PRICE_FIELD[unit]] ?? DEFAULT_PRICES[PRICE_FIELD[unit]])}` })),
    [copy, prices],
  )
  // Only these five keys travel between this card and the Host. The credential
  // is deliberately absent: the card never reads it back from `config.value`,
  // never renders it and never writes it, so a redacted secret cannot leak into
  // the browser payload through this surface.
  const set = useCallback((field: string, value: unknown) => {
    if (!(EDITABLE_FIELDS as readonly string[]).includes(field)) return
    void form.set(field, value)
  }, [form])
  return (
    <div className="xst-card-settings">
      <div>
        <div className="xst-settings-head">
          <h3 className="xst-settings-title">{t('settings.title')}</h3>
          <Tag tone={STATUS_TONE[status]}>{t(`settings.status.${status}`)}</Tag>
          {connection?.mock === true ? <Tag tone="warning">{t('panel.mock')}</Tag> : null}
        </div>
        <p className="xst-settings-desc">{t('settings.description')}</p>
      </div>

      {config.status === 'unavailable' ? <p className="xst-muted">{t('settings.hostUnavailable')}</p> : null}
      {config.status === 'ready' && !config.writable ? <p className="xst-muted">{t('settings.readOnly')}</p> : null}

      <fieldset className="xst-fieldset">
        <legend className="xst-legend">{t('settings.section.app')}</legend>
        <SettingsValueField
          id="xst-client-id"
          label={t('settings.clientId')}
          text={typeof values?.client_id === 'string' ? values.client_id : ''}
          overridden={user.client_id !== undefined}
          invalid={false}
          overriddenLabel={t('settings.overridden')}
          resetLabel={t('settings.reset')}
          invalidLabel={t('settings.invalid')}
          disabled={readOnly}
          hint={t('settings.clientIdHint')}
          onEdit={(text: string) => set('client_id', text)}
          onReset={() => {
            void form.unset('client_id')
          }}
        />
        {typeof values?.client_secret_env === 'string' && values.client_secret_env.trim() !== '' ? (
          // The secret itself never reaches the browser: only the name of the
          // environment variable the Host reads it from.
          <p className="xst-muted">
            {t('settings.secretEnv', { env: values.client_secret_env.trim() })}
          </p>
        ) : null}
        <SettingsValueField
          id="xst-callback-port"
          label={t('settings.callbackPort')}
          text={String(values?.callback_port ?? '')}
          overridden={user.callback_port !== undefined}
          invalid={false}
          overriddenLabel={t('settings.overridden')}
          resetLabel={t('settings.reset')}
          invalidLabel={t('settings.invalidNumber')}
          disabled={readOnly}
          numeric
          hint={t('settings.callbackPortHint')}
          onEdit={(text: string) => {
            const port = Number.parseInt(text, 10)
            if (Number.isFinite(port) && port > 1024 && port < 65_536) set('callback_port', port)
          }}
          onReset={() => {
            void form.unset('callback_port')
          }}
        />
        <p className="xst-muted">
          {t('settings.callbackUri', { uri: `http://127.0.0.1:${values?.callback_port ?? 56131}/callback` })}
        </p>
        <div className="xst-switch-row">
          <Switch
            checked={values?.mock === true}
            onChange={(next) => set('mock', next)}
            label={t('settings.mock')}
            disabled={readOnly}
          />
          <div className="xst-switch-text">
            <span className="xst-switch-label">{t('settings.mock')}</span>
            <span className="xst-switch-hint">{t('settings.mockHint')}</span>
          </div>
        </div>
      </fieldset>

      <fieldset className="xst-fieldset">
        <legend className="xst-legend">{t('settings.section.connection')}</legend>
        <div className="xst-row">
          <Tag tone={STATUS_TONE[status]}>{t(`settings.status.${status}`)}</Tag>
          <span className="xst-muted">{connection === null ? '' : statusDetail(connection, copy)}</span>
        </div>
        {connection?.status === 'connected' && connection.account !== undefined ? (
          <p className="xst-muted">
            {t('settings.account')}: {connection.account.name ?? connection.account.username} (@
            {connection.account.username})
          </p>
        ) : null}
        {connection?.status === 'connected' ? (
          <p className="xst-muted">{t('settings.scopes', { scopes: connection.token.scopes.join(', ') })}</p>
        ) : null}
        {connection?.status === 'pending' ? <p className="xst-muted">{t('settings.connecting')}</p> : null}
        <div className="xst-row">
          {status === 'connected' ? (
            <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => actions.disconnect()}>
              {t('settings.disconnect')}
            </Button>
          ) : (
            <Button
              size="sm"
              variant="primary"
              icon={busy === 'connect' ? <IconLoadingOutlineRegular size={14} /> : undefined}
              disabled={busy !== null || snapshot.host !== 'present'}
              onClick={() => actions.connect()}
            >
              {status === 'expired' ? t('settings.reconnect') : t('settings.connect')}
            </Button>
          )}
        </div>
        <p className="xst-hazard">{t('settings.singleGrantWarning')}</p>
      </fieldset>

      <fieldset className="xst-fieldset">
        <legend className="xst-legend">{t('settings.section.post')}</legend>
        <div className="xst-switch-row">
          <Switch
            checked={values?.post_approval !== false}
            onChange={(next) => set('post_approval', next)}
            label={t('settings.approval')}
            disabled={readOnly}
          />
          <div className="xst-switch-text">
            <span className="xst-switch-label">{t('settings.approval')}</span>
            <span className="xst-switch-hint">{t('settings.approvalHint')}</span>
          </div>
        </div>
        <div className="xst-switch-row">
          <Switch
            checked={values?.cost_confirm !== false}
            onChange={(next) => set('cost_confirm', next)}
            label={t('settings.costConfirm')}
            disabled={readOnly}
          />
          <div className="xst-switch-text">
            <span className="xst-switch-label">{t('settings.costConfirm')}</span>
            <span className="xst-switch-hint">{t('settings.costConfirmHint')}</span>
          </div>
        </div>
      </fieldset>

      <fieldset className="xst-fieldset">
        <legend className="xst-legend">{t('settings.section.cost')}</legend>
        <table className="xst-price-table">
          <tbody>
            {priceRows.map((row) => (
              <tr key={row.unit}>
                <td>{row.label}</td>
                <td>{row.value}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="xst-muted">{t('settings.costNote')}</p>
      </fieldset>

      <fieldset className="xst-fieldset">
        <legend className="xst-legend">{t('settings.section.data')}</legend>
        <p className="xst-muted">{t('settings.eventsCount', { n: snapshot.total, usd: usd(snapshot.costTotal) })}</p>
        <p className="xst-muted">
          {t('panel.footer.usage', { used: count(snapshot.usage?.post_reads ?? 0), cap: count(cap) })}
        </p>
        <p className="xst-muted">{t('settings.eventsHint')}</p>
        <p className="xst-muted">{t('settings.advancedHint')}</p>
      </fieldset>
    </div>
  )
}
