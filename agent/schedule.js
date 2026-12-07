// Cálculo da próxima execução de uma tarefa agendada (horário local do computador).
"use strict";

function nextRun(task, from) {
  if (task.frequency === "interval") return from + Math.max(15, Number(task.every_minutes) || 60) * 60_000;
  const [h, m] = String(task.time || "09:00").split(":").map(Number);
  const d = new Date(from);
  d.setSeconds(0, 0);
  d.setHours(h, m);
  if (task.frequency === "weekly") {
    const want = Number.isInteger(task.weekday) ? task.weekday : 1;
    let add = (want - d.getDay() + 7) % 7;
    if (add === 0 && d.getTime() <= from) add = 7;
    d.setDate(d.getDate() + add);
    return d.getTime();
  }
  if (d.getTime() <= from) d.setDate(d.getDate() + 1);
  return d.getTime();
}

module.exports = { nextRun };
