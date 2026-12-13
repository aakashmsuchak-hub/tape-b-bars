/// Tape B Cloud brand tokens (packages/core/src/scene/theme.ts, ADR 0011): Obsidian and Paper.
library;

import 'display_list.dart';

class ConeTokens {
  const ConeTokens({
    required this.innerFill,
    required this.innerFillFar,
    required this.outerFill,
    required this.outerFillFar,
    required this.innerEdge,
    required this.outerEdge,
    required this.label,
    required this.breach,
  });
  final Color innerFill, innerFillFar, outerFill, outerFillFar, innerEdge, outerEdge, label, breach;
}

class ThemeFonts {
  const ThemeFonts({required this.numeric, required this.ui, required this.editorial});
  final FontSpec numeric, ui, editorial;
}

class ChartTheme {
  const ChartTheme({
    required this.id,
    required this.background,
    required this.surface,
    required this.grid,
    required this.gridStrong,
    required this.axisLine,
    required this.text,
    required this.textMuted,
    required this.textFaint,
    required this.up,
    required this.down,
    required this.crosshair,
    required this.gapHatch,
    required this.warning,
    required this.revision,
    required this.cone,
    required this.fonts,
  });
  final String id;
  final Color background, surface, grid, gridStrong, axisLine, text, textMuted, textFaint;
  final Color up, down, crosshair, gapHatch, warning, revision;
  final ConeTokens cone;
  final ThemeFonts fonts;

  Color get upWick => up;
  Color get downWick => down;
  Color get volumeUp => up;
  Color get volumeDown => down;
  Color get accent => up;
  Color get accentSecondary => down;
}

/// Small text on solid violet uses this ink (theme.ts DOWN_LABEL_INK).
const Color downLabelInk = '#101624';

/// Flutter resolves an empty family to the platform UI font (SF, Roboto, Segoe) - the "system sans" role.
const String fontSans = '';
const String fontEditorialSerif = 'Libre Baskerville';

const ThemeFonts _fonts = ThemeFonts(
  numeric: FontSpec(family: fontSans, size: 12, weight: 500),
  ui: FontSpec(family: fontSans, size: 12, weight: 600),
  editorial: FontSpec(family: fontEditorialSerif, size: 15, weight: 400),
);

const ChartTheme darkTheme = ChartTheme(
  id: 'dark',
  background: '#05060a',
  surface: '#0d1019',
  grid: 'rgba(166,188,229,0.08)',
  gridStrong: 'rgba(166,188,229,0.16)',
  axisLine: 'rgba(33,183,255,0.28)',
  text: '#f5f7fb',
  textMuted: '#a6adbd',
  textFaint: '#6f778a',
  up: '#21B7FF',
  down: '#9665EF',
  crosshair: 'rgba(33,183,255,0.60)',
  gapHatch: 'rgba(166,173,189,0.35)',
  warning: '#ff8a36',
  revision: '#dfb467',
  cone: ConeTokens(
    innerFill: 'rgba(233,238,247,0.075)',
    innerFillFar: 'rgba(233,238,247,0.02)',
    outerFill: 'rgba(233,238,247,0.045)',
    outerFillFar: 'rgba(233,238,247,0.012)',
    innerEdge: 'rgba(233,238,247,0.62)',
    outerEdge: 'rgba(233,238,247,0.42)',
    label: 'rgba(233,238,247,0.72)',
    breach: '#ff8a36',
  ),
  fonts: _fonts,
);

const ChartTheme lightTheme = ChartTheme(
  id: 'light',
  background: '#FBFAF7',
  surface: '#FFFFFF',
  grid: 'rgba(36,33,38,0.07)',
  gridStrong: '#d8ccba',
  axisLine: '#8c7e6e',
  text: '#242126',
  textMuted: '#625c55',
  textFaint: '#6c6258',
  up: '#1467A8',
  down: '#9B6FD6',
  crosshair: 'rgba(20,103,168,0.60)',
  gapHatch: 'rgba(98,92,85,0.40)',
  warning: '#a64730',
  revision: '#805c29',
  cone: ConeTokens(
    innerFill: 'rgba(36,33,38,0.065)',
    innerFillFar: 'rgba(36,33,38,0.018)',
    outerFill: 'rgba(36,33,38,0.045)',
    outerFillFar: 'rgba(36,33,38,0.012)',
    innerEdge: 'rgba(36,33,38,0.70)',
    outerEdge: 'rgba(36,33,38,0.50)',
    label: 'rgba(36,33,38,0.78)',
    breach: '#a64730',
  ),
  fonts: _fonts,
);
