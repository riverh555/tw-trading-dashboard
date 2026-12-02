import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';

// 台新即時推播（分 K／五檔／逐筆）與分 K 路由：台新已設定時優先用台新，失敗退回富果。
// 以暫存資料夾隔離設定，並覆寫 provider 方法來模擬（不連網、不登入）。
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'equilens-taishin-stream-test-'));
process.env.EQUITY_DATA_DIR = dir;
process.env.TAISHIN_PASSWORD = 'test-password';
process.env.FUGLE_API_KEY = 'test-key';

const { saveConfig, resetConfigCache } = await import('../lib/config.mjs');
const { data } = await import('../lib/providers/index.mjs');
const { default: taishin } = await import('../lib/providers/taishin.mjs');
const { default: fugle } = await import('../lib/providers/fugle.mjs');

const orig = {
  tIntraday: taishin.intraday, tQuote: taishin.quoteDetail,
  fIntraday: fugle.intraday, fQuote: fugle.quoteDetail,
};

function setup(enabled = ['taishin', 'fugle'], prefer = {}) {
  resetConfigCache();
  saveConfig({ providers: { enabled, prefer, taishin: { personalId: 'A123456789', certPath: '/x.pfx' } } });
  taishin.intraday = orig.tIntraday;
  taishin.quoteDetail = orig.tQuote;
  fugle.intraday = orig.fIntraday;
  fugle.quoteDetail = orig.fQuote;
}

describe('taishin stream spec', () => {
  it('caps 含 snapshot／intraday／stream', () => {
    assert.equal(taishin.caps.snapshot, 1);
    assert.equal(taishin.caps.intraday, 1);
    assert.equal(taishin.caps.stream, 1);
  });

  it('stream 規格：網址、頻道、方案、批次', () => {
    const s = taishin.stream;
    assert.equal(s.url, 'wss://fubon-api.fugle.tw/marketdata/v1.0/stock/streaming');
    assert.deepEqual(s.channels.full, ['trades', 'candles', 'books']);
    assert.deepEqual(s.channels.lite, ['aggregates']);
    assert.deepEqual(s.channels.book, ['books']);
    assert.equal(s.batch, 50);
    assert.equal(s.plan(), 'taishin');
    assert.ok(s.plans.taishin.limit > 0);
    assert.ok(s.plans.taishin.connections >= 1);
    assert.ok(s.plans.taishin.perMinute > 0);
  });

  it('auth 訊息帶 Bearer token（token 由登入取得，此處未登入為 null）', () => {
    const msg = taishin.stream.auth('ignored-key');
    assert.equal(msg.event, 'auth');
    assert.ok('token' in msg.data);
  });

  it('subscribe／unsubscribe 訊息格式與富果相同', () => {
    assert.deepEqual(taishin.stream.subscribe(['2330', '3406'], 'trades'), { event: 'subscribe', data: { channel: 'trades', symbols: ['2330', '3406'] } });
    assert.deepEqual(taishin.stream.subscribe(['2330']), { event: 'subscribe', data: { channel: 'aggregates', symbols: ['2330'] } });
    assert.deepEqual(taishin.stream.unsubscribe([1, 2]), { event: 'unsubscribe', data: { ids: [1, 2] } });
  });

  it('parse 解析逐筆／五檔／分 K（Fugle 相容協定）', () => {
    const parse = taishin.stream.parse;
    const trade = parse({ event: 'data', channel: 'trades', data: { symbol: '3406', time: 1685338200000000, price: 700, size: 5, volume: 100, bid: 699, ask: 700, serial: 1 } }, { tz: 'Asia/Taipei', lot: 1000 });
    assert.equal(trade.kind, 'trade');
    assert.equal(trade.id, '3406');
    assert.equal(trade.price, 700);

    const book = parse({ event: 'data', channel: 'books', data: { symbol: '3406', time: 1685338200000000, bids: [{ price: 699, size: 3 }], asks: [{ price: 700, size: 4 }] } }, { tz: 'Asia/Taipei', lot: 1000 });
    assert.equal(book.kind, 'book');
    assert.equal(book.bids[0].price, 699);
    assert.equal(book.asks[0].price, 700);

    const candle = parse({ event: 'data', channel: 'candles', data: { symbol: '3406', date: '2023-05-29T13:30:00+08:00', open: 698, high: 702, low: 697, close: 700, volume: 50 } }, { tz: 'Asia/Taipei', lot: 1000 });
    assert.equal(candle.kind, 'candle');
    assert.equal(candle.close, 700);
  });
});

describe('intraday routing (Taishin-first when configured)', () => {
  before(() => setup());
  after(() => { taishin.intraday = orig.tIntraday; fugle.intraday = orig.fIntraday; taishin.quoteDetail = orig.tQuote; fugle.quoteDetail = orig.fQuote; });

  it('台新已設定：分 K 用台新，source 為 taishin', async () => {
    setup();
    taishin.intraday = async () => [['09:01', 1, 2, 0, 1, 10]];
    fugle.intraday = async () => [['09:01', 9, 9, 9, 9, 99]];
    const rows = await data.intraday('3406', '2026-11-25');
    assert.equal(rows[0][1], 1);
    assert.equal(data.source('intraday'), 'taishin');
  });

  it('台新分 K 失敗：退回富果', async () => {
    setup();
    taishin.intraday = async () => { throw new Error('login fail'); };
    fugle.intraday = async () => [['09:01', 9, 9, 9, 9, 99]];
    const rows = await data.intraday('3406', '2026-11-25');
    assert.equal(rows[0][1], 9);
  });

  it('台新分 K 回空：退回富果', async () => {
    setup();
    taishin.intraday = async () => [];
    fugle.intraday = async () => [['09:01', 9, 9, 9, 9, 99]];
    const rows = await data.intraday('3406', '2026-11-25');
    assert.equal(rows[0][1], 9);
  });

  it('使用者指定富果為分 K 優先：用富果', async () => {
    setup(['taishin', 'fugle'], { intraday: 'fugle' });
    taishin.intraday = async () => [['09:01', 1, 2, 0, 1, 10]];
    fugle.intraday = async () => [['09:01', 9, 9, 9, 9, 99]];
    const rows = await data.intraday('3406', '2026-11-25');
    assert.equal(rows[0][1], 9);
    assert.equal(data.source('intraday'), 'fugle');
  });

  it('台新未啟用：分 K 用富果', async () => {
    setup(['fugle']);
    taishin.intraday = async () => [['09:01', 1, 2, 0, 1, 10]];
    fugle.intraday = async () => [['09:01', 9, 9, 9, 9, 99]];
    const rows = await data.intraday('3406', '2026-11-25');
    assert.equal(rows[0][1], 9);
  });
});

describe('stream REST routing (Taishin-first when configured)', () => {
  before(() => setup());
  after(() => { taishin.quoteDetail = orig.tQuote; fugle.quoteDetail = orig.fQuote; });

  it('台新已設定：個股明細用台新，source(stream) 為 taishin', async () => {
    setup();
    taishin.quoteDetail = async () => ({ quote: { symbol: '3406', src: 'taishin' }, trades: [], candles: [] });
    fugle.quoteDetail = async () => ({ quote: { symbol: '3406', src: 'fugle' }, trades: [], candles: [] });
    const d = await data.streamQuote('3406');
    assert.equal(d.quote.src, 'taishin');
    assert.equal(data.source('stream'), 'taishin');
  });

  it('台新明細失敗：退回富果', async () => {
    setup();
    taishin.quoteDetail = async () => { throw new Error('login fail'); };
    fugle.quoteDetail = async () => ({ quote: { symbol: '3406', src: 'fugle' }, trades: [], candles: [] });
    const d = await data.streamQuote('3406');
    assert.equal(d.quote.src, 'fugle');
  });
});
