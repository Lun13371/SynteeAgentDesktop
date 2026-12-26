import SlashMenu from '../SlashMenu/SlashMenu'
import MentionMenu from '../MentionMenu/MentionMenu'
import CommandArgMenu from '../CommandArgMenu/CommandArgMenu'
import { PluginAutoMenu } from './PluginAutoMenu'
import type { SlashCommand, SlashCommandCategory } from '../../../../../shared/slashCommands'
import type { MentionItem } from '../../../../../shared/types'
import type { PluginAutoResult } from '../../../utils/pluginExtApi'

interface ChatInputMenusProps {
  slashCmds: SlashCommand[]
  slashIdx: number
  /** Введённый запрос без '/' — подсветка совпадающего префикса в SlashMenu. */
  slashQuery?: string
  slashCategory?: SlashCommandCategory | 'all'
  slashCounts?: Partial<Record<SlashCommandCategory | 'all', number>>
  slashShowDetail?: boolean
  onSlashCategoryChange?: (category: SlashCommandCategory | 'all') => void
  mentionItems: MentionItem[]
  mentionIdx: number
  argPickerCmd: SlashCommand | null
  argPickerLevel: number
  argPickerChoices: string[]
  argPickerIdx: number
  /** Частично введённый префикс текущего аргумента — подсветка в пикере. */
  argPrefix?: string
  boxRef: React.RefObject<HTMLElement | null>
  onSelectCommand: (cmd: SlashCommand) => void
  onCloseSlash: () => void
  onSelectMention: (item: MentionItem) => void
  onCloseMention: () => void
  onSelectArgChoice: (choice: string) => void
  onCloseArgPicker: () => void
  // Autocomplete-провайдер плагина (registerAutocomplete).
  pluginAuto: PluginAutoResult | null
  pluginAutoIdx: number
  onSelectPluginAuto: (idx: number) => void
  onClosePluginAuto: () => void
}

/**
 * Выпадающие меню автокомплита инпута: слеш-команды (/), @mention-файлы,
 * пикер аргументов команды (enum-выбор) и подсказки autocomplete-провайдера
 * плагина. Все якорятся к инпут-боксу (boxRef).
 */
export function ChatInputMenus({
  slashCmds,
  slashIdx,
  slashQuery,
  slashCategory,
  slashCounts,
  slashShowDetail,
  onSlashCategoryChange,
  mentionItems,
  mentionIdx,
  argPickerCmd,
  argPickerLevel,
  argPickerChoices,
  argPickerIdx,
  argPrefix,
  boxRef,
  onSelectCommand,
  onCloseSlash,
  onSelectMention,
  onCloseMention,
  onSelectArgChoice,
  onCloseArgPicker,
  pluginAuto,
  pluginAutoIdx,
  onSelectPluginAuto,
}: ChatInputMenusProps) {
  const anchor = boxRef as React.RefObject<HTMLElement>
  return (
    <>
      {/* Слеш-меню */}
      <SlashMenu
        commands={slashCmds}
        selectedIndex={slashIdx}
        query={slashQuery}
        anchorRef={anchor}
        onSelect={onSelectCommand}
        onClose={onCloseSlash}
        category={slashCategory}
        counts={slashCounts}
        onCategoryChange={onSlashCategoryChange}
        showDetail={slashShowDetail}
      />

      {/* @mention-меню */}
      <MentionMenu
        items={mentionItems}
        selectedIndex={mentionIdx}
        anchorRef={anchor}
        onSelect={onSelectMention}
        onClose={onCloseMention}
      />

      {/* Пикер аргументов команды (многоуровневый enum-пикер;
          пустой choices + заданная команда = free-text подсказка) */}
      <CommandArgMenu
        cmd={argPickerCmd}
        level={argPickerLevel}
        choices={argPickerChoices}
        selectedIndex={argPickerIdx}
        prefix={argPrefix}
        anchorRef={anchor}
        onSelect={onSelectArgChoice}
        onClose={onCloseArgPicker}
      />

      {/* Подсказки autocomplete-провайдера плагина */}
      <PluginAutoMenu
        auto={pluginAuto}
        selectedIndex={pluginAutoIdx}
        anchorRef={anchor}
        onSelect={onSelectPluginAuto}
      />
    </>
  )
}
