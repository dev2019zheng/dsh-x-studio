/**
 * The browser half of X Studio: one dictionaries namespace, one stylesheet, one
 * controller, and the three seats that share them.
 *
 * Seats and why each exists:
 * - `settings.section` edits the plugin's Host configuration and performs
 *   connect/disconnect inside the shell's settings page.
 * - `sidebar.panellist` adds the navigation row; its `id` is the `main` key, so
 *   the sidebar's own panel router opens the occupant below.
 * - `main` (keyed, one key) is the Bread timeline itself.
 *
 * The Host binding is a nested `ctx.inject`, not a module-level `inject`: with the
 * Host plugin missing the browser still mounts, and the panel says so instead of
 * the whole client plugin never applying.
 * @module dsh-x-studio/client
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import { createPanelController } from './controller.ts'
import { XStudioIcon } from './icon.tsx'
import { LOCALE_NAMESPACE, PANEL_ID, SETTINGS_NAMESPACE, type XStudioConfig, type XStudioRemote } from './contract.ts'
import { en, zh } from './locales.ts'
import { Panel } from './panel.tsx'
import { Settings } from './settings.tsx'
import { installStyles } from './style.ts'

/** Services every seat needs; the Remote namespace is bound separately so its absence is renderable. */
export const inject = ['slots', 'locale', 'configForms']

/** Host configuration namespaces this card may edit, most specific first. */
const CONFIG_NAMESPACES: readonly string[] = [SETTINGS_NAMESPACE, 'dsh-x-studio']

/**
 * Register the settings card, the sidebar row and the Bread panel.
 * @param ctx - browser services used by these contributions.
 */
export function apply(ctx: ClientContext): void {
  const t = ctx.locale.bind(LOCALE_NAMESPACE)
  const controller = createPanelController()

  ctx.effect(() => () => {
    controller.dispose()
  }, 'dsh-x-studio: panel controller')
  ctx.effect(() => ctx.locale.register(LOCALE_NAMESPACE, { zh, en }), 'dsh-x-studio: dictionaries')
  ctx.effect(() => installStyles(), 'dsh-x-studio: stylesheet')

  // The Host arrives or leaves with the socket, and the panel follows it rather
  // than assuming a service that the other half may not have provided.
  ctx.inject(['remote'], (scope) => {
    scope.inject(['remote.xStudio'], (inner) => {
      scope.effect(() => {
        const namespace = (inner.remote as unknown as Record<string, XStudioRemote | undefined>).xStudio
        if (namespace === undefined) {
          controller.detach()
          return () => {}
        }
        controller.attach(namespace)
        controller.start()
        return () => {
          controller.detach()
        }
      }, 'dsh-x-studio: host binding')
    })
  })

  ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: PANEL_ID,
    locale: LOCALE_NAMESPACE,
    inject: () => ({ hooks: { panel: controller }, actions: controller.actions }),
  }, Panel)), 'dsh-x-studio: bread panel')

  ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_ID,
    order: 40,
    locale: LOCALE_NAMESPACE,
    label: () => t('nav'),
  }, XStudioIcon)), 'dsh-x-studio: sidebar entry')

  // A deployment that never composed the plugin's Host entry serves no namespace,
  // and then this card leaves no trace in the settings page.
  ctx.effect(() => ctx.configForms.whileServed([...CONFIG_NAMESPACES], (served) => {
    const namespace = served.has(SETTINGS_NAMESPACE) ? SETTINGS_NAMESPACE : [...served][0]
    if (namespace === undefined) return () => {}
    const form = ctx.configForms.get<XStudioConfig>(namespace)
    return ctx.slots.inject('settings.section', () => ctx.slots.register({
      name: 'settings.section',
      id: PANEL_ID,
      order: 60,
      label: () => t('nav'),
      locale: LOCALE_NAMESPACE,
      inject: () => ({ hooks: { panel: controller }, actions: controller.actions, form }),
    }, Settings))
  }), 'dsh-x-studio: settings card')
}
