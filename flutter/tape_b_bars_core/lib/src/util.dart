/// Numeric helpers that reproduce JavaScript semantics where the TypeScript core relies on them.
library;

/// `Math.floor(a / b)` for integers. Dart's `~/` truncates toward zero, which differs for negatives.
int floorDiv(int a, int b) {
  final q = a ~/ b;
  return (a % b != 0 && ((a < 0) != (b < 0))) ? q - 1 : q;
}

/// `Math.floor(x)` returning an int.
int floorToInt(num x) => x.floor();

/// Normalise -0.0 to 0.0 (the TypeScript core does the same so fixtures compare exactly).
double cleanZero(double x) => x == 0 ? 0.0 : x;

double clampDouble(double v, double lo, double hi) => v < lo ? lo : (v > hi ? hi : v);

/// `Number(x.toPrecision(12))`.
double toPrecision12(double x) => double.parse(x.toStringAsPrecision(12));

bool isFiniteNum(Object? x) => x is num && x.isFinite;
