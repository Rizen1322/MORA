import fs from 'node:fs';
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
} from 'discord.js';
import type { RemoteQueueItem } from '../routes/lan-sync.ts';

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function formatProgressBar(positionSec: number, durationSec: number, width = 14): string {
  const ratio = durationSec > 0 ? Math.max(0, Math.min(1, positionSec / durationSec)) : 0;
  const idx = Math.min(width - 1, Math.max(0, Math.round(ratio * (width - 1))));
  let bar = '';
  for (let i = 0; i < width; i++) {
    bar += i === idx ? '🔘' : i < idx ? '▬' : '─';
  }
  return bar;
}

export interface NowPlayingRenderInput {
  trackId: string | null;
  title: string;
  artist: string;
  playing: boolean;
  positionSec: number;
  durationSec: number;
  volume: number;
  shuffle: boolean;
  repeat: string;
  liked?: boolean;
  bpm?: number | null;
  contextLabel?: string;
  mode: 'sync' | 'standalone';
  transitionMethod?: string;
  queue: RemoteQueueItem[];
  queueIndex: number;
  coverPath?: string | null;
}

export function buildNowPlayingMessage(input: NowPlayingRenderInput): {
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<ButtonBuilder | StringSelectMenuBuilder>[];
  files: AttachmentBuilder[];
} {
  const files: AttachmentBuilder[] = [];
  let hasCover = false;
  if (input.coverPath && fs.existsSync(input.coverPath)) {
    files.push(new AttachmentBuilder(input.coverPath, { name: 'cover.jpg' }));
    hasCover = true;
  }

  const embed = new EmbedBuilder()
    .setColor(input.playing ? 0x7c5cff : 0x64748b)
    .setAuthor({
      name: input.playing
        ? `MORA · Сейчас играет${input.mode === 'sync' ? ' (Синхронизация)' : ''}`
        : 'MORA · Пауза',
    });

  if (!input.trackId) {
    embed
      .setTitle('Очередь пуста')
      .setDescription('Используйте `/play`, `/wave`, `/playlist` или `/liked`, чтобы включить музыку в голосовом канале.');
  } else {
    const progress = `${formatProgressBar(input.positionSec, input.durationSec)}\n\`${formatDuration(input.positionSec)} / ${formatDuration(input.durationSec)}\``;
    const upNext = input.queue[input.queueIndex + 1];
    const repeatLabel = input.repeat === 'one' ? 'Трек' : input.repeat === 'all' ? 'Очередь' : 'Выкл';

    embed
      .setTitle(input.title || 'Без названия')
      .setDescription(`**${input.artist || 'Неизвестный исполнитель'}**\n\n${progress}`)
      .addFields(
        {
          name: 'Источник',
          value: input.contextLabel || 'MORA',
          inline: true,
        },
        {
          name: 'Настройки',
          value: `🔊 ${Math.round(input.volume)}% · 🔀 ${input.shuffle ? 'Вкл' : 'Выкл'} · 🔁 ${repeatLabel}`,
          inline: true,
        },
      );

    if (input.bpm && input.bpm > 0) {
      embed.addFields({
        name: 'Темп',
        value: `${Math.round(input.bpm)} BPM${input.transitionMethod ? ` · ${input.transitionMethod}` : ''}`,
        inline: true,
      });
    }

    if (upNext) {
      embed.setFooter({
        text: `Далее: ${upNext.title}${upNext.artist ? ` — ${upNext.artist}` : ''} (${formatDuration(upNext.duration)})`,
      });
    }
    if (hasCover) {
      embed.setThumbnail('attachment://cover.jpg');
    }
  }

  const disabled = !input.trackId;
  const row1 = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId('mora:prev')
      .setEmoji('⏮️')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled),
    new ButtonBuilder()
      .setCustomId('mora:toggle')
      .setEmoji(input.playing ? '⏸️' : '▶️')
      .setStyle(input.playing ? ButtonStyle.Primary : ButtonStyle.Success)
      .setDisabled(disabled),
    new ButtonBuilder()
      .setCustomId('mora:skip')
      .setEmoji('⏭️')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled),
    new ButtonBuilder()
      .setCustomId('mora:mix')
      .setLabel('Mix')
      .setEmoji('🎛️')
      .setStyle(ButtonStyle.Primary)
      .setDisabled(disabled),
    new ButtonBuilder()
      .setCustomId('mora:stop')
      .setEmoji('⏹️')
      .setStyle(ButtonStyle.Danger),
  );

  const row2 = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId('mora:shuffle')
      .setEmoji('🔀')
      .setStyle(input.shuffle ? ButtonStyle.Success : ButtonStyle.Secondary)
      .setDisabled(disabled),
    new ButtonBuilder()
      .setCustomId('mora:repeat')
      .setEmoji(input.repeat === 'one' ? '🔂' : '🔁')
      .setStyle(input.repeat !== 'off' ? ButtonStyle.Success : ButtonStyle.Secondary)
      .setDisabled(disabled),
    new ButtonBuilder()
      .setCustomId('mora:like')
      .setEmoji(input.liked ? '💖' : '🤍')
      .setStyle(input.liked ? ButtonStyle.Success : ButtonStyle.Secondary)
      .setDisabled(disabled),
    new ButtonBuilder()
      .setCustomId('mora:wave')
      .setLabel('Волна')
      .setEmoji('🌊')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('mora:queue')
      .setLabel('Очередь')
      .setEmoji('📜')
      .setStyle(ButtonStyle.Secondary),
  );

  const components: ActionRowBuilder<ButtonBuilder | StringSelectMenuBuilder>[] = [row1, row2];

  const upcoming = input.queue.slice(input.queueIndex + 1, input.queueIndex + 16);
  if (upcoming.length > 0) {
    const select = new StringSelectMenuBuilder()
      .setCustomId('mora:jump')
      .setPlaceholder(`Выбрать трек из очереди (${upcoming.length})...`)
      .addOptions(
        upcoming.map((item, idx) =>
          new StringSelectMenuOptionBuilder()
            .setLabel(`${idx + 1}. ${item.title || 'Без названия'}`.slice(0, 100))
            .setDescription(`${item.artist || 'Неизвестный'} · ${formatDuration(item.duration)}`.slice(0, 100))
            .setValue(`${input.queueIndex + 1 + idx}:${item.trackId}`.slice(0, 100)),
        ),
      );
    components.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select));
  }

  return { embeds: [embed], components, files };
}

export function buildQueueMessage(
  queue: RemoteQueueItem[],
  currentIndex: number,
  page = 1,
  contextLabel?: string,
): {
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<ButtonBuilder>[];
} {
  const pageSize = 10;
  const upcoming = queue.slice(Math.max(0, currentIndex + 1));
  const current = queue[currentIndex];
  const totalPages = Math.max(1, Math.ceil(upcoming.length / pageSize));
  const safePage = Math.max(1, Math.min(totalPages, page));
  const start = (safePage - 1) * pageSize;
  const slice = upcoming.slice(start, start + pageSize);

  const lines: string[] = [];
  if (current) {
    lines.push(`**Сейчас играет:** ${current.title} — ${current.artist || 'Неизвестный'} \`[${formatDuration(current.duration)}]\`\n`);
  }
  if (slice.length === 0) {
    lines.push('_Дальше в очереди пока пусто._');
  } else {
    slice.forEach((item, idx) => {
      lines.push(`**${start + idx + 1}.** ${item.title} — ${item.artist || 'Неизвестный'} \`[${formatDuration(item.duration)}]\``);
    });
  }

  const embed = new EmbedBuilder()
    .setColor(0x7c5cff)
    .setTitle(`📜 Очередь${contextLabel ? ` · ${contextLabel}` : ''}`)
    .setDescription(lines.join('\n').slice(0, 4000))
    .setFooter({ text: `Страница ${safePage} из ${totalPages} · Всего впереди: ${upcoming.length}` });

  const components: ActionRowBuilder<ButtonBuilder>[] = [];
  if (totalPages > 1) {
    components.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`mora:qpage:${Math.max(1, safePage - 1)}`)
          .setEmoji('⬅️')
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(safePage <= 1),
        new ButtonBuilder()
          .setCustomId(`mora:qpage:${Math.min(totalPages, safePage + 1)}`)
          .setEmoji('➡️')
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(safePage >= totalPages),
      ),
    );
  }

  return { embeds: [embed], components };
}
