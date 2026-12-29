//! The shared planner also persists its messages in transition history.
//! Translate at display time so saved plans and exported JSON stay intact.
use super::{Locale, locale};
use std::borrow::Cow;

pub fn label(text: &str) -> &str {
    if locale() == Locale::En {
        english(text)
    } else {
        text
    }
}

#[rustfmt::skip]
fn english(text: &str) -> &str {
    match text {
        "Классический битматч" => "Classic beatmatch",
        "Клубный beatmatch-blend" => "Club beatmatch blend",
        "Треки плавно сходятся по темпу. При включённой передаче частот бас переходит за одну долю, а первый трек затихает за два такта." => "The tempos gradually align. With frequency handoff enabled, the bass crosses over in one beat and the first track fades out over two bars.",
        "Кроссовер 250 Гц, моно-бас <120 Гц, мгновенная смена баса с 1/8-долевой паузой, M/S-карман для вокала и резонансный HPF + реверб-шлейф на выходе." => "250 Hz crossover, mono bass below 120 Hz, a bass swap with a 1/8-beat pause, M/S space for vocals and a resonant high-pass filter with a reverb tail.",
        "Виниловый тормоз + реверб-хвост" => "Vinyl brake + reverb tail",
        "Экспоненциальный tape-stop тормоз A (1–1.5 доли) в короткий реверб-шлейф, переходящий в сильную долю B." => "Deck A slows like a tape stop over 1–1.5 beats, leaving a short reverb tail into B's downbeat.",
        "Авто-захват реального дропа B за 4–6 тактов, LPF-вход интро B, жёсткий Bass Swap в дроп и двойной V-чоп финала A." => "Locks onto B's drop 4–6 bars ahead. B enters through a low-pass filter, the bass switches at the drop and A ends with a double V-chop.",
        "Мгновенная смена саба на 1-й доле + 8-тактовый мэшап вокала A поверх низковокального бита B с сайдчейном." => "The sub-bass switches on beat one. A's vocals ride over B's mostly instrumental beat for eight bars with sidechain compression.",
        "Плавный диагональный рост B (0%→95%) через LPF под полной громкостью A + HPF A во второй половине → Drop Swap." => "B rises from 0% to 95% through a low-pass filter under A at full volume. A's high-pass filter opens in the second half before the drop swap.",
        "Плотный 4-тактовый S-кросс с LPF-входом B 2 такта, вертикальным Bass Flip точно в дроп B на 3-м такте и HPF-уходом A." => "A four-bar S-curve brings B in through a low-pass filter over two bars. The bass switches at B's drop in bar three and A exits through a high-pass filter.",
        "8-тактовый Full-Power бленд с противофазной волной фильтров и середины + вертикальный Bass Flip на 5-м такте." => "An eight-bar blend at full power, with opposing filter and midrange sweeps and a bass switch in bar five.",
        "Разгон A с резонансным HPF и NoiseRiser → микро-вакуум реверба → удар прямо в измеренный дроп B." => "A builds with a resonant high-pass filter and rising noise, followed by a brief reverb break and a cut to B's drop.",
        "Заморозка атмосферного FDN-реверба A на выходе (без конфликта тональностей) и мягкий вход B сквозь LPF." => "A's reverb freezes on exit to avoid a key clash as B eases in through a low-pass filter.",
        "Встречные резонансные фильтры (HPF на A и LPF на B), пересекающиеся на мгновенной смене баса с M/S-карманом." => "Opposing resonant filters on A and B meet at a quick bass swap with M/S processing to leave space for vocals.",
        "Чёткий стерео-гейт с автопанорамой рубит A на восьмые в последнем такте, очищает бас и растворяет в ревербе перед ударом B." => "A stereo gate with auto-pan chops A into eighth notes in the last bar, clears the bass and fades into reverb before B hits.",
        "Бит-гейт: вокал → бит" => "Beat gate · vocals first",
        "Сначала вокал A уходит под гейт и уступает место вокалу B поверх бита A, затем бит A сменяется битом B." => "A gated fade swaps A's vocals for B's over A's beat, then the beat switches to B.",
        "Бит-гейт: бит → вокал" => "Beat gate · beat first",
        "Сначала бит A мгновенно сменяется битом B под вокалом A, затем вокал A рубится стерео-гейтом и уступает вокалу B." => "B's beat takes over under A's vocals. A stereo gate then cuts A's vocals to make room for B's.",
        "Длинное сведение, где бочка B ритмично качает трек A через сайдчейн-пампинг до смены баса." => "A long blend where B's kick rhythmically ducks A until the bass switches.",
        "Совмещение дропов A и B на одной доле с 2-тактовой перекличкой баса, моно-басом и лимитером soft-clip." => "Both drops land on the same beat with two bars of bass call and response, mono bass and a soft-clip limiter.",
        "Ритмичные Hot-Cue тизеры B с прогрессивным HPF/дакингом A и замороженным ревербом перед полным раскрытием дропа B." => "Rhythmic hot cues tease B as A fades through a high-pass filter. The reverb freezes before B's full drop.",
        "Слэм в сильную долю" => "Slam on the one",
        "Короткий подъём перед стыком. A звучит до границы фразы, а первый удар B проходит с открытым спектром." => "A short build takes A to the phrase boundary. B hits at full bandwidth.",
        "Подводный фильтр" => "Underwater filter",
        "Плавное погружение A под резонансный LPF с тёплым реверб-шлейфом и всплытие B из глубины к сильной доле." => "A sinks into a resonant low-pass filter with a warm reverb tail, and B rises to the downbeat.",
        "Призрачный EQ-микс" => "Ghost EQ blend",
        "Незаметное подмешивание верхов B под A, ротация середины с вокальным карманом и чёткая смена баса по фразе." => "B's highs slip under A, the mids rotate to leave space for vocals and the bass switches on the phrase.",
        "Двойной / половинный темп" => "Double / half time",
        "Математический переход 2:1 / 1:2 с выравниванием сильных долей и быстрой сменой воспринимаемой скорости." => "A 2:1 or 1:2 tempo switch aligns the downbeats for a quick change of pace.",
        "Фильтр-чоппер" => "Filter chop",
        "Фильтр и громкость A пульсируют по полдоли в последнем такте. B выходит на передний план в сильную долю." => "A's filter and volume pulse every half beat in the last bar. B takes over on the downbeat.",
        "Разгон темпа (Pitch-Ride)" => "Tempo ramp (Pitch-Ride)",
        "Общий темп плавно меняется от A к B в пределах заданного лимита (4–14%). Бас переходит в середине фразы." => "Both tracks glide from A’s tempo to B’s within the selected limit (4–14%). The bass changes hands halfway through the phrase.",
        "Плавное совместное ведение темпа от BPM A к BPM B (4–18%) со сменой баса в середине фразы." => "Both tracks glide from A's tempo to B's (4–18%), with a bass swap halfway through the phrase.",
        "Райзер-дроп" => "Riser drop",
        "Нарастающий HPF + NoiseRiser и 1/4-долевой вдох на A с мгновенным раскрытием дропа B вверх по темпу или энергии." => "A rising high-pass filter and noise build to a quarter-beat pause on A, then B drops at a higher tempo or energy level.",
        "Эстафета баса" => "Bass relay",
        "Верх B появляется первым. На общей сильной доле бас переходит к B, а середина A уступает место в течение такта." => "B's highs enter first. The bass switches to B on a shared downbeat and A's mids fade over one bar.",
        "Сухой стык по фразе" => "Dry phrase cut",
        "A заканчивается на границе фразы, B начинает с сильной доли без эффектов." => "A ends at the phrase boundary and B starts on the downbeat without effects.",
        "Ответ затактом" => "Pickup response",
        "A уступает место короткому вступлению B перед первым ударом такта." => "A makes room for B's short pickup before the first beat of the bar.",
        "бас плавно передаётся на сильной доле в середине перехода, чтобы уменьшить конфликт басовых линий" => "The bass shifts on a downbeat midway through the transition to avoid a clash.",
        "текущий трек ещё на полной энергии: середины меняются по очереди на смене баса, затем текущий уходит через фильтр — две ведущие партии почти не звучат вместе" => "A is still at full energy. The mids switch in stages at the bass swap, then A fades through a filter to keep the leads apart.",
        "тональности конфликтуют: середина треков меняется по очереди на смене баса, длина сведения не сокращается" => "The keys clash, so the mids switch in stages at the bass swap without shortening the blend.",
        "средние частоты обоих треков плотные: середина следующего трека входит приглушённой" => "Both tracks have dense mids, so B enters with its mids turned down.",
        "текущий трек уходит в эхо по сетке битов: повторы ложатся на доли следующего трека" => "A's echo repeats in time with B's beats.",
        "темп совпадает" => "The tempos match.",
        "вход и выход на границах фраз" => "Entry and exit align with phrase boundaries.",
        "выход на сильной доле" => "Exit on a downbeat.",
        "текущий трек звучит до конца" => "The current track plays to the end.",
        "тональность неизвестна" => "Unknown key",
        "та же тональность" => "Same key",
        "соседняя тональность" => "Adjacent keys",
        "близкая тональность" => "Closely related keys",
        "энергетический сдвиг" => "Energy shift",
        "конфликт тональностей" => "Key clash",
        "параллельный мажор/минор" => "Relative major/minor",
        "диагональный переход" => "Diagonal key change",
        "Эхо + затакт" => "Echo + pickup",
        "Ввести затакт B под A и ограниченным эхом, раскрыть его устойчивую сильную долю." => "B's pickup enters under A with a short echo before its downbeat.",
        "Адаптивное эхо" => "Adaptive echo",
        "Подобрать атаку B по измеренным RMS и onset, сохранив начало записи." => "B's attack follows measured RMS and onset timing, keeping the intro intact.",
        "Естественный брейк" => "Natural break",
        "Подвести звучащий B к измеренной паузе A и плавно передать музыку." => "B comes in smoothly during a measured pause in A.",
        "Полутемповая передача" => "Half-time handoff",
        "Передать бас на общей границе темпов 2:1 без растяжения." => "The bass switches at a shared 2:1 tempo boundary without time stretching.",
        "Обмен перкуссией" => "Percussion exchange",
        "Ввести верх B, освободить середину и затем передать бас." => "B's highs enter first, followed by a midrange shift and bass swap.",
        "Двухступенчатый бас" => "Two-stage bass",
        "Сначала убрать низ A, затем в две доли ввести низ B." => "A's bass drops out, then B's bass comes in over two beats.",
        "Короткий dub throw" => "Short dub throw",
        "Один короткий посыл и два тихих повтора вместо длинного хвоста." => "A short send with two quiet repeats replaces a long tail.",
        "Замедляющееся эхо" => "Slowing echo",
        "Замедлить последние повторы A поверх уже входящего более медленного B." => "A's last repeats slow down as the slower B comes in.",
        "Фильтр к приходу энергии" => "Filter rise",
        "Раскрыть спектр B к измеренному подъёму его энергии." => "B's full spectrum opens up as its energy rises.",
        "Вход по затуханию" => "Fade entry",
        "Подвести B до затухания хвоста A и передать музыку на сильной доле." => "B enters before A fades out and takes over on the downbeat.",
        "Короткий тормоз" => "Short brake",
        "Тормозить разреженную фразу A под уже входящим B и попасть в его сильную долю." => "A slows during a sparse phrase as B enters, landing on B's downbeat.",
        "Вступление B до последней доли приглушено полностью; сильная доля B совмещена с передачей." => "B's intro is muted until the last beat and its downbeat aligns with the handoff.",
        "Начало B сохранено с первого слышимого сэмпла; вариант предназначен для прослушивания." => "B starts at the first audible sample for this preview.",
        "новый голос начинается сразу: предыдущий голос убран отдельно, измеренная инструментальная партия сохраняет ритм сведения" => "B's vocals start immediately. A's vocals drop out separately so the instrumental keeps the beat.",
        "первые слова нового трека не ждут вокальной маски: текущая запись целиком плавно уступает им место" => "The whole track fades to make room for the first words of the next song.",
        "новый голос открыт до первой измеренной атаки; текущий заканчивается в доступной измеренной паузе" => "B's vocals open before the first detected attack. A's vocals end in a measured pause.",
        "звучащая фраза текущего голоса заканчивается до передачи: громкость деки сохраняет её окончание" => "The current vocal phrase finishes before the handoff, with the deck level held through the last word.",
        "Естественный хвост A перед сохранённым началом B" => "A fades naturally before B's full intro.",
        "Короткая передача полной записи у структурного закрытия A" => "Short handoff at the end of a section in A.",
        "Пробная передача у предполагаемой границы фразы A" => "Trial handoff near a likely phrase boundary in A.",
        "громкость в середине перехода выровнена по измеренным полосам: без ямы от одновременного спада обеих дек" => "Measured frequency levels prevent a volume dip as both decks fade.",
        "бас текущего трека уходит вместе с ним: у следующего в переходе нет своего баса" => "A's bass fades with the track because B has no bass during the transition.",
        "басовые треки меняются фейдерами за несколько секунд вокруг смены баса: без переключения" => "A gradual bass crossfade over several seconds avoids an abrupt switch.",
        "бас следующего трека входит тихо заранее и забирает низ за такт: смена бита не звучит как переключение" => "B's bass enters quietly and takes over in one bar for a smooth beat change.",
        "бас передаётся, когда у следующего трека появляется свой бас: без провала" => "The bass switches when B's bass starts to avoid a dip.",
        "бас передаётся на измеренной границе фразы следующего трека: сохранены точки входа, выхода и передача голоса" => "The bass switches at B's phrase boundary with the original cue points and vocal handoff intact.",
        "сведение по проверенной локальной сетке: общий BPM всей песни не используется" => "Beatmatching follows the verified local grid instead of the overall song tempo.",
        "подводка к измеренному вступлению: фильтры создают напряжение, бас открывается на сильной доле, инструментал уходящего трека остаётся коротким эхом" => "Filters build tension before the intro. The bass opens on the downbeat and A's instrumental leaves a short echo.",
        "инструментальный такт удерживает пульс затухающего финала до прихода следующей музыкальной части; уровень вокала проверен по отделённой партии" => "An instrumental bar keeps the pulse through the fade until the next section. The isolated vocal track was checked for level.",
        "вокальное эхо отвечает в измеренной паузе и полностью закрывается перед новой фразой" => "The vocal echo fills a measured pause and fades out before the next phrase.",
        "наложение выключено в настройках длительности" => "Overlap is disabled in the duration settings.",
        "треки одного альбома идут подряд: без паузы и без наложения" => "Consecutive album tracks play without gaps or overlap.",
        "источник не разрешает обработку звука: без наложения" => "The source disallows audio processing, so tracks play without overlap.",
        "кроссфейд выключен: без наложения" => "Crossfade is off and tracks play without overlap.",
        "анализ обоих треков ещё не готов" => "Analysis is pending for both tracks.",
        "анализ текущего трека ещё не готов" => "Analysis is pending for the current track.",
        "анализ следующего трека ещё не готов" => "Analysis is pending for the next track.",
        "в треке нет звука: переход без наложения" => "The track is silent, so there is no overlap.",
        "слишком короткий звуковой фрагмент для наложения" => "The audio is too short to overlap.",
        "тональность не определена уверенно" => "Uncertain key",
        "не нашлось общих фраз с достаточным запасом звука" => "No matching phrases had enough audio left for a transition.",
        "у одного из треков нет устойчивого ритма" => "One track has no steady beat.",
        "повторы музыки не ложатся на такты найденной сетки битов: такты не совпадут, сведение по этой сетке не используется" => "The repeating pattern falls outside the detected bars, so this beat grid was skipped.",
        "сетка битов неустойчива или уверенность низкая" => "The beat grid is unstable or confidence is low.",
        "полосы не измерены: исходный план" => "No frequency measurements available. Using the original plan.",
        "альтернативы полного микса не дали заметного улучшения" => "Alternative mixes showed no clear improvement.",
        "переход привязан к измеренной структуре" => "The transition follows the measured song structure.",
        "полный микс: короче общий участок, A уходит по окончании своего раздела" => "Shorter overlap lets A exit at the end of its section.",
        "полный микс: выход на соседней фразе, где текущий трек слышно заканчивает раздел" => "The mix exits on a nearby phrase where the current section ends.",
        "полный микс: без стыковки ритмов, ровнее путь громкости и баса" => "Skipping beatmatching keeps the volume and bass more even.",
        "полный микс: следующий трек входит со своего начала, без срезанного затакта и вступления" => "The next track starts with its full pickup and intro.",
        "измерения неполны: исходный план, неизвестный вокал не оценивался как тишина" => "Measurements were incomplete. Unknown vocals did not count as silence.",
        "альтернативы не дали подтверждённого улучшения с запасом" => "The alternatives showed no clear improvement.",
        "меньше потерянных фраз и конфликтов без ухудшения расчётного провала мощности" => "Fewer lost phrases and clashes with no added drop in estimated power.",
        "переход по кнопке «Следующий»: начинается у ближайшей музыкальной доли" => "Next starts the transition at the nearest beat.",
        "переход по кнопке «Следующий»: плавная передача из текущего места" => "Next starts a smooth transition from the current position.",
        "Плавный кроссфейд" => "Smooth crossfade",
        "мягкий кроссфейд по длительности файла" => "Gentle crossfade based on track duration.",
        "источник не разрешает обработку звука: переключение без наложения" => "The source disallows audio processing, so tracks switch without overlap.",
        "переключение вручную: быстрое затухание" => "Manual skip with a quick fade.",
        "конфликтующие тональные середины расходятся мягче; бас и новый голос сохраняются" => "A gentler midrange swap reduces key clashes and preserves the bass and new vocal.",
        "короткая остановка инструментального финала с понижением тона перед сменой темпа" => "The instrumental outro briefly slows and drops in pitch before the tempo changes.",
        "смена темпа через измеренный инструментальный хвост: следующий трек подготовлен заранее, бас входит на сильную долю после ухода старых барабанов, окончание звучит до конца" => "The tempo changes during the full instrumental outro. B's bass enters on the downbeat after A's drums end.",
        "два ритма не звучат одновременно: под первым тактом следующего звучит только отфильтрованный хвост эха" => "Only a filtered echo tail plays under B's first bar, keeping the rhythms apart.",
        "два ритма не звучат одновременно: эхо текущего на 3/4 доли, приглушённое фильтром, звучит под первым тактом следующего" => "Only a filtered three-quarter-beat echo plays under B's first bar, keeping the rhythms apart.",
        "текущий трек звучит почти до конца" => "The current track plays almost to the end.",
        "резкий финал и резкое начало: наложение испортило бы оба трека" => "A sharp ending and a sharp intro would clash if overlapped.",
        "стык без наложения с короткой паузой" => "A short pause separates the tracks.",
        "текущий трек затихает сам: следующий нарастает внутри его затухания" => "The next track rises as the current one fades naturally.",
        "тишина в начале и в конце обрезана, переход в самом конце трека" => "Leading and trailing silence are trimmed for a transition at the very end.",
        "переход начинается раньше: музыка текущего трека держит тихое начало следующего до прихода его основной части" => "An earlier start supports the quiet intro until the next track builds.",
        "уход через фильтр: бас и верха текущего трека растворяются до того, как входит ритм следующего" => "A filter fades out the bass and highs before the next rhythm enters.",
        "тональности конфликтуют: середина треков меняется по очереди, а не звучит одновременно" => "The keys clash, so the midranges switch in stages.",
        "плотные средние частоты меняются по очереди, чтобы уменьшить конфликт мелодий" => "The dense midranges switch in stages to avoid a melody clash.",
        "верха и бас меняются по очереди, чтобы уменьшить конфликт разных ритмов" => "The highs and bass switch separately to keep the rhythms from clashing.",
        "передача по измеренному затуханию" => "Handoff timed to the measured fade",
        "плавный переход с постоянной мощностью" => "Equal-power crossfade",
        "бас и верха текущего трека растворяются до того, как вступает бит следующего: две бочки не звучат вместе" => "The current bass and highs fade before the next beat to avoid overlapping kicks.",
        "вступление следующего плотное, голос в нём не измерен: середина текущего трека отступает, две ведущие партии не звучат в полную силу" => "B has a dense intro with no vocal measurements. A's mids recede to keep both leads from peaking together.",
        "ритмы двух треков не звучат одновременно; между последней строкой текущего и первой строкой следующего — не меньше такта инструментала" => "At least one instrumental bar separates the vocals, and the rhythms stay apart.",
        "готов только текущий вокал: он уходит в измеренной паузе до заметного входа следующего трека; новый голос не заглушается" => "Only A's vocal analysis is ready. A's vocals end during a pause, leaving B's vocals intact.",
        "готов только анализ нового голоса: текущий трек плавно уходит до его первого измеренного вступления; голос после выбранной точки входа не заглушается" => "Only B's vocal analysis is ready. A fades before B's first detected vocal to keep the new vocals clear.",
        "выделенные вокальные партии передаются отдельно от инструментала, без наложения основных голосов" => "The vocal stems switch independently of the instruments to avoid overlapping lead vocals.",
        "голос текущего трека заканчивается в паузе до смены основы" => "The current vocal ends during a pause before the backing track changes.",
        "пауза в голосе не найдена: голос текущего трека плавно уводится к моменту смены" => "No vocal pause was found, so the current vocal fades out by the handoff.",
        "голос следующего трека открывается в начале своей фразы" => "The next vocal comes in at the start of its phrase.",
        "голос следующего трека мягко открывается сразу после текущего" => "The next vocal eases in right after the current one.",
        "последнее слово текущего голоса повторяется эхом и затихает до входа нового голоса" => "The last word echoes and fades before the next vocal enters.",
        "остаток старого голоса в аккомпанементе приглушается: вокальная полоса уходящего трека убирается к входу нового голоса" => "A's vocal range fades before the next vocal enters to reduce bleed from the backing track.",
        "Источник не поддерживает обработку перехода" => "This source does not support transition processing.",
        "Неизвестная версия сценария" => "Unknown transition recipe version",
        "Неизвестный пресет" => "Unknown preset",
        "Некорректная темповая карта" => "Invalid tempo map",
        "Для тактов нужна надёжная сетка 4/4" => "Bars require a reliable 4/4 beat grid.",
        "Длительность должна быть от 0,5 до 64 секунд" => "Duration must be between 0.5 and 64 seconds.",
        "Старт B и передача должны находиться внутри перехода" => "B's start and the handoff must fall within the transition.",
        "Переход выходит за конец A" => "Transition extends past the end of A.",
        "Переход выходит за конец B" => "Transition extends past the end of B.",
        "Некорректные кривые" => "Invalid curves",
        "Некорректная полоса" => "Invalid automation lane",
        "Некорректная или повторная полоса" => "Invalid or duplicate automation lane",
        "Узлы кривой должны идти от 0 до 1 по возрастанию" => "Curve points must increase from 0 to 1.",
        "Громкость должна плавно соединяться с сольным воспроизведением: A 1→0, B 0→1" => "Volume must match solo playback at both ends (A 1→0, B 0→1).",
        "В конце B должен вернуться к исходному EQ/фильтру" => "B must end with its original EQ and filter settings.",
        "В начале A должен сохранить исходный EQ/фильтр" => "A must start with its original EQ and filter settings.",
        "Некорректный исходный план" => "Invalid base plan",
        "Ручной переход по фразам" => "Manual phrase transition",
        "проверка рендером: выбран вариант с меньшим суммарным музыкальным и техническим риском" => "The render check favored a mix with lower musical and technical risk.",
        "Сохранённый оценённый переход для этих аудиозаписей" => "Saved rated transition for these tracks",
        _ => text,
    }
}

pub fn reason(text: &str) -> Cow<'_, str> {
    if locale() == Locale::Ru {
        return text.into();
    }
    let translated = english(text);
    if translated != text {
        return translated.into();
    }
    measured_reason(text)
}

// Dynamic planner messages embed measured values in plain text. Keep the
// original precision and leave unknown messages from other versions alone.
fn measured_reason(text: &str) -> Cow<'_, str> {
    let values = text
        .split_whitespace()
        .filter(|part| part.parse::<f64>().is_ok())
        .collect::<Vec<_>>();
    let boundary = if text.contains("фразы") {
        "phrase"
    } else if text.contains("четырёх тактов") {
        "four-bar"
    } else {
        "bar"
    };
    match values.as_slice() {
        [bars,a,b] if text.starts_with("сведение по битам на ") => {
            let relation = if text.ends_with("(половинный темп)") { " (half time)" }
                else if text.ends_with("(двойной темп)") { " (double time)" } else { "" };
            format!("Beatmatched over {bars} bars, {a} → {b} BPM{relation}.")
        }
        [a,b,t] if text.starts_with("общий темп плавно переходит") => format!("Both tracks glide from {a} to {b} BPM over {t} s with the beats in sync and pitch preserved."),
        [t] if text.starts_with("пропускается ") => format!("Skips {t} s of the outro."),
        [beats] if text.starts_with("рисунок ударных выровнен") => format!("Drums aligned by shifting B's downbeat (beats: {beats})."),
        [t] if text.starts_with("вход в следующий трек с ") => format!("B starts at {t} s to match the energy and song structure."),
        [pct] if text.starts_with("темп отличается на ") => format!("A {pct}% tempo gap needs a longer blend than available. Using a smooth fade without beatmatching."),
        [a,b,pct,max] if text.starts_with("темп отличается слишком сильно") => format!("Beatmatching {a} and {b} BPM would require {pct}% stretch, above the {max}% limit. Using a smooth fade."),
        [t] if text.starts_with("наложение ") => format!("{t} s overlap with volume matching."),
        [t] if text.starts_with("темп текущего вокала сохраняется") => format!("B matches the current vocal tempo and returns to its own tempo over {t} s."),
        [beats,ms] if text.starts_with("атаки бочки уточнены") => format!("Kick timing adjusted by {ms} ms based on {beats} measured beats."),
        [a,b] if text.starts_with("петля с размывом") => format!("{a} and {b} BPM do not match. A's last bar loops through a filter and echo as the calmer B fades in."),
        [a,b] if text.starts_with("петля с ускорением") => format!("{a} and {b} BPM align on the nearest grid. A's last bar before the {boundary} boundary loops down to 1/8 bar as B hits its downbeat."),
        [a,b] if text.starts_with("смена на сильной доле") => {
            let entry = if text.ends_with("со своего начала") { "from the start" } else { "on the downbeat" };
            format!("{a} and {b} BPM do not match. A echoes out at the {boundary} boundary and B enters {entry}.")
        }
        [] if text.starts_with("смена темпа на сильной доле") => format!("Tempo changes on the downbeat at the {boundary} boundary with a short, click-free cut."),
        [t] if text.starts_with("передача по измеренному затуханию,") => format!("Handoff timed to the measured fade, {t} s."),
        [t] if text.starts_with("плавный переход с постоянной мощностью,") => format!("Equal-power crossfade, {t} s."),
        [t] if text.starts_with("вступление следующего трека поверх") => format!("B's intro plays over A for {t} s. B's beat enters after A's stops."),
        [a,b] if text.starts_with("эхо-выход: темпы") => {
            let entry = if text.contains("последний такт") { "A's last bar echoes under B's downbeat." } else { "B starts over the echo of A's quiet outro." };
            format!("{a} and {b} BPM do not match. {entry}")
        }
        _ if text.starts_with("Некорректная точка ") => text.replacen("Некорректная точка ", "Invalid cue point ", 1),
        _ => return text.into(),
    }.into()
}

#[cfg(test)]
mod tests {
    use super::*;
    use mora_audio::plan::{CREATIVE_STYLES, dj::STYLES, plan};
    use serde_json::json;

    #[test]
    fn all_dj_styles_have_english_names_and_descriptions() {
        for (name, hint) in STYLES
            .iter()
            .map(|s| (s.2, s.3))
            .chain(CREATIVE_STYLES.iter().map(|s| (s.1, s.2)))
        {
            for text in [name, hint] {
                assert!(
                    !english(text).chars().any(|c| ('А'..='я').contains(&c)),
                    "{text}"
                );
            }
        }
    }

    #[test]
    fn pending_analysis_and_measured_reasons_keep_their_meaning() {
        let p = plan(&json!({
            "from":{"id":"a","duration":180,"mixingAllowed":true},
            "to":{"id":"b","duration":180,"mixingAllowed":true},
            "settings":{"enabled":true}
        }))
        .unwrap();
        assert_eq!(
            english(p["fallbackReason"].as_str().unwrap()),
            "Analysis is pending for both tracks."
        );
        assert_eq!(
            measured_reason("сведение по битам на 8 тактов, 76.0 ↔ 152.0 BPM (половинный темп)"),
            "Beatmatched over 8 bars, 76.0 → 152.0 BPM (half time)."
        );
        assert_eq!(measured_reason("custom message 42"), "custom message 42");
    }
}
