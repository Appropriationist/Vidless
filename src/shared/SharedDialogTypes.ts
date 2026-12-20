import type {ReactNode} from 'react'
// Minimal dialog contract shared by the mobile and car layouts. Kept independent
// of the full SharedDialog provider during the staged car UI rebase.
export type SharedDialogScrollLayout = {readonly label: string; readonly footer: ReactNode; readonly footerClassName?: string}
export type SharedDialogPresentation = 'auto' | 'dialog' | 'sheet'
export type SharedDialogScroll = 'body' | 'panel'
export type SharedDialogInitialFocus = (panel: HTMLElement) => HTMLElement | null
