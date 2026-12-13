import 'package:flutter/gestures.dart';
import 'package:flutter/scheduler.dart';
import 'package:flutter/widgets.dart';
import 'package:tape_b_bars_core/tape_b_bars_core.dart' as core;

import 'painter.dart';

/// The Flutter counterpart of the web `createChart`: owns nothing but input translation and painting.
/// Gestures become the same core Intents the DOM adapter produces:
///   drag → PanBy (+ Fling on release, stepped by a Ticker), pinch/trackpad → ZoomAt at the focal point,
///   mouse wheel → ZoomAt, hover / long-press → Hover, double-tap → GoLive.
class TapeBBarsChart extends StatefulWidget {
  const TapeBBarsChart({super.key, required this.controller});
  final core.ChartController controller;

  @override
  State<TapeBBarsChart> createState() => _TapeBBarsChartState();
}

class _TapeBBarsChartState extends State<TapeBBarsChart> with SingleTickerProviderStateMixin {
  final _repaint = ChangeNotifier();
  late final Ticker _flingTicker = createTicker(_onFlingTick);
  core.Scene? _scene;
  double _flingVx = 0;
  Duration _lastFling = Duration.zero;
  double _lastScale = 1;
  Offset? _lastFocal;
  int _pointers = 0;

  core.ChartController get _c => widget.controller;

  @override
  void initState() {
    super.initState();
    _c.onInvalidate = _invalidate;
  }

  @override
  void didUpdateWidget(TapeBBarsChart old) {
    super.didUpdateWidget(old);
    if (old.controller != widget.controller) {
      old.controller.onInvalidate = null;
      _c.onInvalidate = _invalidate;
      _invalidate();
    }
  }

  @override
  void dispose() {
    // Mirrors destroy(): stop the ticker, drop the callback, release the notifier. Nothing outlives us.
    _flingTicker.dispose();
    _c.onInvalidate = null;
    _repaint.dispose();
    super.dispose();
  }

  void _invalidate() {
    _scene = null;
    // ignore: invalid_use_of_protected_member, invalid_use_of_visible_for_testing_member
    _repaint.notifyListeners();
  }

  core.Scene _currentScene() => _scene ??= _c.scene();

  void _onFlingTick(Duration elapsed) {
    final dt = (elapsed - _lastFling).inMicroseconds / 1000.0;
    _lastFling = elapsed;
    if (dt <= 0) return;
    // Same decay law as the web host (core stepFling), applied as a pan of the distance travelled.
    final before = _c.viewport.rightSlot;
    final step = core.stepFling(_c.viewport, _flingVx, dt);
    _c.dispatch(core.PanBy((before - step.state.rightSlot) * _c.viewport.barSpacing, 0));
    _flingVx = step.nextVx;
    if (!step.active) _flingTicker.stop();
  }

  void _stopFling() {
    if (_flingTicker.isActive) _flingTicker.stop();
    _flingVx = 0;
  }

  Offset _plotLocal(Offset p) => p; // plot starts at (0, 0) in the core layout

  @override
  Widget build(BuildContext context) {
    final dpr = MediaQuery.maybeDevicePixelRatioOf(context) ?? 1.0;
    return LayoutBuilder(builder: (context, box) {
      _c.resize(box.maxWidth, box.maxHeight);
      return Listener(
        onPointerDown: (_) {
          _pointers++;
          _stopFling();
        },
        onPointerUp: (_) => _pointers = (_pointers - 1).clamp(0, 10),
        onPointerCancel: (_) => _pointers = (_pointers - 1).clamp(0, 10),
        onPointerSignal: (e) {
          if (e is PointerScrollEvent) {
            final factor = 1 / (1 + (e.scrollDelta.dy.clamp(-180, 180)) * 0.0022);
            _c.dispatch(core.ZoomAt(_plotLocal(e.localPosition).dx, factor));
          }
        },
        child: MouseRegion(
          onHover: (e) => _c.dispatch(core.Hover(e.localPosition.dx, e.localPosition.dy)),
          onExit: (_) => _c.dispatch(const core.HoverEnd()),
          child: GestureDetector(
            behavior: HitTestBehavior.opaque,
            onDoubleTap: () => _c.dispatch(const core.GoLive()),
            onLongPressStart: (d) => _c.dispatch(core.Hover(d.localPosition.dx, d.localPosition.dy)),
            onLongPressMoveUpdate: (d) => _c.dispatch(core.Hover(d.localPosition.dx, d.localPosition.dy)),
            onLongPressEnd: (_) => _c.dispatch(const core.HoverEnd()),
            onScaleStart: (d) {
              _lastScale = 1;
              _lastFocal = d.localFocalPoint;
            },
            onScaleUpdate: (d) {
              final prev = _lastFocal ?? d.localFocalPoint;
              if (_pointers >= 2 || d.pointerCount >= 2) {
                // Pinch: zoom anchored at the focal point, as on the web.
                final f = d.horizontalScale / _lastScale;
                if (f.isFinite && f > 0 && (f - 1).abs() > 1e-4) _c.dispatch(core.ZoomAt(d.localFocalPoint.dx, f));
                _lastScale = d.horizontalScale;
              } else {
                _c.dispatch(core.PanBy(d.localFocalPoint.dx - prev.dx, 0));
              }
              _lastFocal = d.localFocalPoint;
            },
            onScaleEnd: (d) {
              final vx = d.velocity.pixelsPerSecond.dx / 1000; // px per ms, the core's unit
              if (d.pointerCount <= 1 && vx.abs() > 0.08) {
                _flingVx = vx;
                _lastFling = Duration.zero;
                _flingTicker.start();
              }
            },
            child: RepaintBoundary(
              child: CustomPaint(
                painter: DisplayListPainter(() => _currentScene().base, dpr: dpr, repaint: _repaint),
                foregroundPainter: DisplayListPainter(() => _currentScene().overlay, dpr: dpr, repaint: _repaint),
                size: Size(box.maxWidth, box.maxHeight),
              ),
            ),
          ),
        ),
      );
    });
  }
}
