import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:soldiermart/models/partner.dart';
import 'package:soldiermart/models/product.dart';
import 'package:soldiermart/services/api_client.dart';
import 'package:soldiermart/state/app_state.dart';

import 'support/fake_backend.dart';

const _burger = PartnerItem(id: 'b1', nameRu: 'Бургер', nameKk: 'Бургер', description: '', price: 2000, icon: Icons.fastfood);
const _cola = PartnerItem(id: 'c1', nameRu: 'Кола', nameKk: 'Кола', description: '', price: 500, icon: Icons.local_drink);
const _pizza = PartnerItem(id: 'p1', nameRu: 'Пицца', nameKk: 'Пицца', description: '', price: 3000, icon: Icons.restaurant);
const _burgers = Partner(id: 'burger', name: 'Бургерная', description: '', etaMinutes: 30, minOrder: 0, items: [_burger, _cola]);
const _pizzeria = Partner(id: 'pizza', name: 'Пиццерия', description: '', etaMinutes: 50, minOrder: 0, items: [_pizza]);

Future<(AppState, FakeBackend)> _loggedIn() async {
  final b = FakeBackend()..partnersResult = const [_burgers, _pizzeria];
  final app = AppState(backend: b);
  await app.checkCredentials('0', '0000');
  await app.verifyFace(Uint8List(1));
  await app.loadPartners();
  return (app, b);
}

void main() {
  test('корзина доставки: одна точка за раз, количество и сумма', () async {
    final (app, _) = await _loggedIn();
    expect(app.partners.length, 2);

    app.addPartnerItem(_burgers, _burger);
    app.addPartnerItem(_burgers, _burger);
    app.addPartnerItem(_burgers, _cola);
    expect(app.partnerCartId, 'burger');
    expect(app.partnerCount, 3);
    expect(app.partnerTotal, 4500);
    expect(app.cartCount, 0, reason: 'корзина магазина не трогается');

    // другая точка: заказ начинается заново
    app.addPartnerItem(_pizzeria, _pizza);
    expect(app.partnerCartId, 'pizza');
    expect(app.partnerCount, 1);

    app.removePartnerItem(_pizza);
    expect(app.partnerCartId, isNull);
  });

  test('заказ доставки: деньги, очистка корзины, тот же requestId при повторе', () async {
    final (app, b) = await _loggedIn();
    app.addPartnerItem(_burgers, _burger);
    app.addPartnerItem(_burgers, _cola);

    b.partnerOrderResult = const OrderResponse(failure: OrderFailure.network);
    var r = await app.placePartnerOrder();
    expect(r.ok, isFalse);
    expect(app.partnerCount, 2, reason: 'при ошибке связи корзина остаётся');

    b.partnerOrderResult = OrderResponse(code: '777777', balance: 7500, eta: DateTime.now().add(const Duration(minutes: 30)));
    r = await app.placePartnerOrder();
    expect(r.ok, isTrue);
    expect(r.code, '777777');
    expect(app.balance, 7500);
    expect(app.partnerCount, 0);
    expect(b.partnerOrders.length, 2);
    final ids = b.partnerOrders.map((x) => x.split('|')[1]).toSet();
    expect(ids.length, 1, reason: 'повтор после обрыва связи с тем же requestId');
    expect(b.partnerOrders.first, startsWith('burger|'));
    expect(b.partnerOrders.first, endsWith('b1x1,c1x1'));
  });

  test('выход очищает доставку', () async {
    final (app, _) = await _loggedIn();
    app.addPartnerItem(_burgers, _burger);
    app.logout();
    expect(app.partners, isEmpty);
    expect(app.partnerCount, 0);
    expect(app.partnerCartId, isNull);
  });

  test('партнёр исчез из меню: корзина доставки чистится', () async {
    final (app, b) = await _loggedIn();
    app.addPartnerItem(_burgers, _burger);
    b.partnersResult = const [_pizzeria];
    await app.loadPartners();
    expect(app.partnerCount, 0);
  });

  test('сторонний заказ в истории: партнёр и статус доставки', () {
    final o = OrderRecord.fromJson({
      'id': 'x', 'code': '123456', 'total': 2500, 'status': 'ready', 'createdAt': '2026-11-22T10:00:00Z',
      'kind': 'partner', 'partnerName': 'Бургерная', 'partnerStatus': 'on_way', 'partnerEta': '2026-11-22T10:30:00Z',
      'items': [{'nameRu': 'Бургер', 'nameKk': 'Бургер', 'price': 2000, 'qty': 1}],
    });
    expect(o.isPartner, isTrue);
    expect(o.partnerName, 'Бургерная');
    expect(o.partnerStatus, 'on_way');
    expect(o.partnerEta, isNotNull);
    final shop = OrderRecord.fromJson({
      'id': 'y', 'code': '1', 'total': 1, 'status': 'ready', 'createdAt': '2026-11-22T10:00:00Z', 'kind': 'shop', 'items': [],
    });
    expect(shop.isPartner, isFalse);
  });
}
