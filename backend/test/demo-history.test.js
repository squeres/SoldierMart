import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { seedDemoHistory, seedDemoPartner } from '../src/demo-history.js';

// История зависит от «сегодня»: на некоторых датах случайный сторонний заказ получался меньше
// минимальной суммы партнёра, и сервер разработки падал при старте (так было 2 декабря 2026).
test('демо-история создаётся на разных датах (в том числе 02.12.2026)', async () => {
  for (const iso of ['2026-12-02T10:00:00Z', '2026-03-15T05:00:00Z', '2027-07-01T18:30:00Z']) {
    const t = new Date(iso);
    const app = await createApp({ adminKey: 'k', automationIntervalMs: 0, partnerIntervalMs: 0, now: () => t });
    try {
      assert.equal(await seedDemoPartner({ db: app.db, partners: app.partners }), true);
      const made = await seedDemoHistory({
        db: app.db, repo: app.repo, warehouse: app.warehouse, auto: app.auto, partners: app.partners,
        timeZone: 'Asia/Almaty', now: () => t,
      });
      assert.equal(made, true, iso);
      const { rows } = await app.db.query("SELECT count(*)::int AS n, min(total)::int AS low FROM orders WHERE kind = 'partner'");
      assert.ok(rows[0].n > 0, iso);
      assert.ok(rows[0].low >= 1000, `${iso}: сторонний заказ меньше минимума`);
    } finally {
      await app.close();
    }
  }
});
