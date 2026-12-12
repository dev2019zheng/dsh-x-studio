/**
 * The sidebar row's mark: an original glyph for X Studio — a bread slice, the
 * panel's name, cut by the X of the network it reads.
 *
 * Drawn inline in `currentColor` so the sidebar decides the colour for hover,
 * selection and theme, with no asset pipeline and no second palette.
 * @module dsh-x-studio/client/icon
 */

import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'

/** Geometry shared by the sidebar mark and the standalone `icon.svg`. */
export const MARK_PATHS = {
  /** Round-topped loaf: the panel's name. */
  loaf: 'M7.4 3.5h9.2c2.15 0 3.9 1.75 3.9 3.9v9.2c0 2.15-1.75 3.9-3.9 3.9H7.4a3.9 3.9 0 0 1-3.9-3.9V7.4c0-2.15 1.75-3.9 3.9-3.9Z',
  /** The X, cut through the middle and slightly overshooting the crust. */
  slashA: 'M8.6 8.6l6.8 6.8',
  slashB: 'M15.4 8.6l-6.8 6.8',
  /** Two crumb notches on the upper crust. */
  crumbA: 'M8.6 5.4h1.6',
  crumbB: 'M12.2 5.4h2.2',
} as const

/**
 * Render the X Studio mark for a navigation row.
 * @param props.size - glyph box the sidebar asks for.
 * @param props.active - whether this panel is the open one; kept for the row's own emphasis.
 * @returns the inline SVG mark.
 */
export function XStudioIcon({ size, active }: PropsRuntime<'sidebar.panellist'>) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      data-xst-mark={active ? 'active' : 'idle'}
    >
      <path d={MARK_PATHS.loaf} opacity={active ? 1 : 0.85} />
      <path d={MARK_PATHS.slashA} />
      <path d={MARK_PATHS.slashB} />
      <path d={MARK_PATHS.crumbA} opacity={0.6} />
      <path d={MARK_PATHS.crumbB} opacity={0.6} />
    </svg>
  )
}
