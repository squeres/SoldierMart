/**
 * Местное время магазина. Поставки «по средам в 7–9 утра» и выручка «за сегодня» считаются
 * в часовом поясе части, а не сервера. По умолчанию Asia/Almaty (задаётся SHOP_TZ).
 */

const WEEKDAYS = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
const formatters = new Map();

function fmt(tz) {
  if (!formatters.has(tz)) {
    formatters.set(
      tz,
      new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        weekday: 'short',
        hourCycle: 'h23',
      }),
    );
  }
  return formatters.get(tz);
}

/** Проверка, что такой часовой пояс есть. */
export function isValidTimeZone(tz) {
  try {
    fmt(tz).format(new Date());
    return true;
  } catch {
    return false;
  }
}

/** Местные дата, час и день недели (1 = понедельник ... 7 = воскресенье). */
export function zonedParts(date, tz) {
  const p = {};
  for (const { type, value } of fmt(tz).formatToParts(date)) p[type] = value;
  const y = Number(p.year);
  const m = Number(p.month);
  const d = Number(p.day);
  return {
    y,
    m,
    d,
    hour: Number(p.hour),
    minute: Number(p.minute),
    second: Number(p.second),
    weekday: WEEKDAYS[p.weekday],
    date: `${p.year}-${p.month}-${p.day}`,
  };
}

/** Смещение пояса от UTC в минутах в данный момент. */
export function offsetMinutes(date, tz) {
  const p = zonedParts(date, tz);
  const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.hour, p.minute, p.second);
  return Math.round((asUtc - Math.floor(date.getTime() / 1000) * 1000) / 60000);
}

/** Момент времени по местной дате 'YYYY-MM-DD' и часам. */
export function zonedTime(dateStr, hour, minute, tz) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d, hour, minute);
  const off = offsetMinutes(new Date(guess), tz);
  return new Date(guess - off * 60000);
}

/** Начало местных суток, в которые попадает момент. */
export function startOfLocalDay(date, tz) {
  return zonedTime(zonedParts(date, tz).date, 0, 0, tz);
}

/** Сдвиг местной даты 'YYYY-MM-DD' на n дней. */
export function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return t.toISOString().slice(0, 10);
}

/** День недели местной даты 'YYYY-MM-DD' (1 = понедельник). */
export function weekdayOf(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const w = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return w === 0 ? 7 : w;
}

export const WEEKDAY_NAMES = {
  1: 'понедельник',
  2: 'вторник',
  3: 'среда',
  4: 'четверг',
  5: 'пятница',
  6: 'суббота',
  7: 'воскресенье',
};

/** «по средам», «по понедельникам» и т. д. */
export const WEEKDAY_PLURAL = {
  1: 'по понедельникам',
  2: 'по вторникам',
  3: 'по средам',
  4: 'по четвергам',
  5: 'по пятницам',
  6: 'по субботам',
  7: 'по воскресеньям',
};
