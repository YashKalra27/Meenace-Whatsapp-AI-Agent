// How times and money read in messages, shared by every tool.

const IST_STAMP = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});

/** "Mon, 28 Dec, 09:30" in Indian time, from epoch milliseconds. */
export const istWhen = (ms: number) => IST_STAMP.format(new Date(ms));

/** Whole rupees with Indian commas: "₹1,23,457". */
export const inr = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;
