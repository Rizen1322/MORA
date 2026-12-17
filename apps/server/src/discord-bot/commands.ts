import { SlashCommandBuilder } from 'discord.js';

/**
 * Parses a time string like "1:30", "1:02:05", "90", or "90s" into seconds.
 * Returns null if invalid.
 */
export function parseTimeToSec(input: string): number | null {
  const clean = input.trim().toLowerCase().replace(/s$/, '');
  if (!clean) return null;
  if (/^\d+(?:\.\d+)?$/.test(clean)) {
    const val = Number(clean);
    return Number.isFinite(val) && val >= 0 ? val : null;
  }
  const parts = clean.split(':');
  if (parts.length < 2 || parts.length > 3) return null;
  if (parts.some((p) => !/^\d+$/.test(p))) return null;
  const nums = parts.map(Number);
  if (parts.length === 2) {
    const [m, s] = nums;
    if (s >= 60) return null;
    return m * 60 + s;
  }
  const [h, m, s] = nums;
  if (m >= 60 || s >= 60) return null;
  return h * 3600 + m * 60 + s;
}

export function buildSlashCommands() {
  return [
    new SlashCommandBuilder()
      .setName('join')
      .setDescription('Подключить бота MORA к вашему голосовому каналу'),

    new SlashCommandBuilder()
      .setName('leave')
      .setDescription('Отключить бота от голосового канала'),

    new SlashCommandBuilder()
      .setName('play')
      .setDescription('Включить трек, ссылку или поиск из MORA / YT Music / SoundCloud')
      .addStringOption((opt) =>
        opt
          .setName('query')
          .setDescription('Название трека, исполнитель или ссылка (YouTube / SoundCloud)')
          .setRequired(true)
          .setAutocomplete(true),
      )
      .addStringOption((opt) =>
        opt
          .setName('source')
          .setDescription('Где искать')
          .addChoices(
            { name: 'Авто (Библиотека -> YT Music)', value: 'auto' },
            { name: 'Только библиотека MORA', value: 'library' },
            { name: 'YouTube Music', value: 'ytmusic' },
            { name: 'YouTube', value: 'youtube' },
            { name: 'SoundCloud', value: 'soundcloud' },
          ),
      )
      .addBooleanOption((opt) =>
        opt.setName('next').setDescription('Поставить следующим после текущего трека'),
      ),

    new SlashCommandBuilder()
      .setName('wave')
      .setDescription('Запустить Мою волну MORA в Discord')
      .addStringOption((opt) =>
        opt
          .setName('source')
          .setDescription('Источник волны')
          .addChoices(
            { name: 'Моя волна (библиотека)', value: 'own' },
            { name: 'Волна Яндекса', value: 'yandex' },
            { name: 'Онлайн-волна (YT Music / SoundCloud)', value: 'online' },
          ),
      )
      .addStringOption((opt) =>
        opt
          .setName('mood')
          .setDescription('Настроение волны')
          .addChoices(
            { name: 'Обычное', value: 'normal' },
            { name: 'Спокойное', value: 'calm' },
            { name: 'Энергичное', value: 'energetic' },
          ),
      )
      .addStringOption((opt) =>
        opt
          .setName('diversity')
          .setDescription('Разнообразие')
          .addChoices(
            { name: 'Знакомое', value: 'familiar' },
            { name: 'Баланс', value: 'balanced' },
            { name: 'Открытия', value: 'discover' },
          ),
      ),

    new SlashCommandBuilder()
      .setName('playlist')
      .setDescription('Включить плейлист из MORA')
      .addStringOption((opt) =>
        opt
          .setName('name')
          .setDescription('Название плейлиста')
          .setRequired(true)
          .setAutocomplete(true),
      ),

    new SlashCommandBuilder()
      .setName('liked')
      .setDescription('Включить ваши лайкнутые треки из MORA'),

    new SlashCommandBuilder()
      .setName('nowplaying')
      .setDescription('Показать интерактивный пульт текущего трека'),

    new SlashCommandBuilder()
      .setName('np')
      .setDescription('Показать текущий трек (алиас /nowplaying)'),

    new SlashCommandBuilder()
      .setName('queue')
      .setDescription('Показать очередь воспроизведения')
      .addIntegerOption((opt) =>
        opt.setName('page').setDescription('Страница очереди').setMinValue(1),
      ),

    new SlashCommandBuilder()
      .setName('skip')
      .setDescription('Пропустить текущий трек'),

    new SlashCommandBuilder()
      .setName('prev')
      .setDescription('Вернуться к предыдущему треку'),

    new SlashCommandBuilder()
      .setName('mix')
      .setDescription('Сделать DJ-микс переход на следующий трек прямо сейчас'),

    new SlashCommandBuilder()
      .setName('pause')
      .setDescription('Поставить воспроизведение на паузу'),

    new SlashCommandBuilder()
      .setName('resume')
      .setDescription('Продолжить воспроизведение'),

    new SlashCommandBuilder()
      .setName('seek')
      .setDescription('Перемотать трек (например: 1:30 или 45)')
      .addStringOption((opt) =>
        opt.setName('time').setDescription('Позиция (мм:сс или секунды)').setRequired(true),
      ),

    new SlashCommandBuilder()
      .setName('volume')
      .setDescription('Изменить громкость бота в Discord (0-150%)')
      .addIntegerOption((opt) =>
        opt
          .setName('percent')
          .setDescription('Громкость в процентах (0-150)')
          .setRequired(true)
          .setMinValue(0)
          .setMaxValue(150),
      ),

    new SlashCommandBuilder()
      .setName('shuffle')
      .setDescription('Переключить режим перемешивания (Shuffle)'),

    new SlashCommandBuilder()
      .setName('repeat')
      .setDescription('Выбрать режим повтора')
      .addStringOption((opt) =>
        opt
          .setName('mode')
          .setDescription('Режим повтора')
          .setRequired(true)
          .addChoices(
            { name: 'Выключен', value: 'off' },
            { name: 'Вся очередь', value: 'all' },
            { name: 'Один трек', value: 'one' },
          ),
      ),

    new SlashCommandBuilder()
      .setName('like')
      .setDescription('Поставить лайк текущему треку в MORA'),

    new SlashCommandBuilder()
      .setName('dislike')
      .setDescription('Дизлайкнуть текущий трек и пропустить'),

    new SlashCommandBuilder()
      .setName('remove')
      .setDescription('Удалить трек из очереди по номеру')
      .addIntegerOption((opt) =>
        opt.setName('position').setDescription('Номер трека в очереди (1, 2, ...)').setRequired(true).setMinValue(1),
      ),

    new SlashCommandBuilder()
      .setName('clear')
      .setDescription('Очистить предстоящую очередь'),

    new SlashCommandBuilder()
      .setName('sync')
      .setDescription('Включить или выключить 2-стороннюю синхронизацию с приложением MORA')
      .addBooleanOption((opt) =>
        opt.setName('enabled').setDescription('Синхронизировать с MORA').setRequired(true),
      ),

    new SlashCommandBuilder()
      .setName('247')
      .setDescription('Режим 24/7 (бот не выходит из канала, когда все ушли)')
      .addBooleanOption((opt) =>
        opt.setName('enabled').setDescription('Включить 24/7').setRequired(true),
      ),
  ].map((c) => c.toJSON());
}
