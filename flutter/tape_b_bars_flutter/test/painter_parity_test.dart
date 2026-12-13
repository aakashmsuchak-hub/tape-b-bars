import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:flutter/material.dart' hide TextAlign, TextBaseline;
import 'package:flutter_test/flutter_test.dart';
import 'package:tape_b_bars_flutter/tape_b_bars_flutter.dart' as tb;

/// Cross-language parity: the scene below was built by the TypeScript engine (flutter/tool/export_ts_scene.mjs).
/// Flutter paints it with no knowledge of how it was made; the pixels must carry the brand's meaning.
void main() {
  testWidgets('Flutter paints a TypeScript-built scene with the same colours and geometry', (tester) async {
    final json = (jsonDecode(File('test/fixtures/ts_scene.json').readAsStringSync()) as Map).cast<String, Object?>();
    final scene = tb.Scene.fromJson(json);
    final w = scene.width.toInt(), h = scene.height.toInt();

    late ByteData pixels;
    await tester.runAsync(() async {
      final rec = ui.PictureRecorder();
      final canvas = Canvas(rec);
      tb.paintPrimitives(canvas, scene.base, 1);
      tb.paintPrimitives(canvas, scene.overlay, 1);
      final img = await rec.endRecording().toImage(w, h);
      pixels = (await img.toByteData(format: ui.ImageByteFormat.rawRgba))!;
    });
    Color at(double x, double y) {
      final i = (y.round() * w + x.round()) * 4;
      return Color.fromARGB(pixels.getUint8(i + 3), pixels.getUint8(i), pixels.getUint8(i + 1), pixels.getUint8(i + 2));
    }

    // Obsidian paper, exactly.
    expect(at(5, 5), tb.parseColor('#05060a'));

    // Every candle with a body tall enough to sample is filled in its direction's colour:
    // blue rises (close above open on screen), violet falls.
    final candles = scene.base.whereType<tb.CandlesOp>().single;
    // The plot is the area left of the price axis gutter; the first slot sits half outside it (margin).
    final plotRight = scene.base.whereType<tb.RectOp>().elementAt(1).x;
    var checked = 0;
    for (var i = 0; i < candles.x.length; i++) {
      final o = candles.open[i], c = candles.close[i];
      if ((o - c).abs() < 4 || candles.x[i] - candles.bodyWidth < 0 || candles.x[i] + candles.bodyWidth > plotRight) continue;
      final rising = c < o;
      expect(at(candles.x[i], (o + c) / 2), tb.parseColor(rising ? candles.up : candles.down), reason: 'candle $i rising=$rising');
      checked++;
    }
    expect(checked, greaterThan(20));
  });
}
