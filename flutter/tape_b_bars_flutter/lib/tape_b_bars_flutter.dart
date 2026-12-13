/// Flutter host for Tape B Bars. The chart logic lives in tape_b_bars_core (pure Dart, shared contract
/// with the TypeScript engine); this package only paints display lists and translates gestures.
library;

export 'package:tape_b_bars_core/tape_b_bars_core.dart';

export 'src/chart_widget.dart';
export 'src/painter.dart';
export 'src/relay_feed.dart';
export 'src/text_measurer.dart';
