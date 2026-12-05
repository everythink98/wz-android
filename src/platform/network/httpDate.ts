const imfDate =
  /^(?<weekday>[A-Za-z]{3}), (?<day>\d{2}) (?<month>[A-Za-z]{3}) (?<year>\d{4}) (?<time>\d{2}:\d{2}:\d{2}) GMT$/;
const rfc850Date =
  /^(?<weekday>[A-Za-z]{6,9}), (?<day>\d{2})-(?<month>[A-Za-z]{3})-(?<year>\d{2}) (?<time>\d{2}:\d{2}:\d{2}) GMT$/;
const asctimeDate =
  /^(?<weekday>[A-Za-z]{3}) (?<month>[A-Za-z]{3}) (?<day> \d|\d{2}) (?<time>\d{2}:\d{2}:\d{2}) (?<year>\d{4})$/;

const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function parseHttpDate(value: string | null): number | undefined {
  if (value === null) return undefined;
  const match = imfDate.exec(value) ?? rfc850Date.exec(value) ?? asctimeDate.exec(value);
  if (!match?.groups || match[0] !== value) return undefined;

  const { weekday, month, day, year, time } = match.groups;
  const weekdayIndex = weekdays.findIndex((name) => name === weekday || name.slice(0, 3) === weekday);
  const monthIndex = months.indexOf(month);
  const dayOfMonth = Number(day);
  const [hour, minute, second] = time.split(':').map(Number);
  const leapSecond = second === 60 && hour === 23 && minute === 59;
  if (weekdayIndex < 0 || monthIndex < 0 || hour > 23 || minute > 59 || (second > 59 && !leapSecond)) return undefined;

  // JavaScript dates have no leap second. Keep the cutoff inside the stated UTC day.
  const timestampInYear = (fullYear: number) =>
    Date.UTC(fullYear, monthIndex, dayOfMonth, hour, minute, leapSecond ? 59 : second, leapSecond ? 999 : 0);
  let fullYear = Number(year);
  if (year.length === 2) {
    const limit = new Date(Date.now());
    limit.setUTCFullYear(limit.getUTCFullYear() + 50);
    fullYear += Math.floor(limit.getUTCFullYear() / 100) * 100;
    if (timestampInYear(fullYear) > limit.getTime()) fullYear -= 100;
  }
  if (fullYear < 1900) return undefined;

  const timestamp = timestampInYear(fullYear);
  const date = new Date(timestamp);
  return date.getUTCMonth() === monthIndex && date.getUTCDate() === dayOfMonth && date.getUTCDay() === weekdayIndex
    ? timestamp
    : undefined;
}
