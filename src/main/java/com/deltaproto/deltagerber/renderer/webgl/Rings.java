package com.deltaproto.deltagerber.renderer.webgl;

import com.deltaproto.deltagerber.model.gerber.operation.GraphicsTransform;

import java.awt.Shape;
import java.awt.geom.Area;
import java.awt.geom.PathIterator;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.List;

/**
 * Closed rings as packed {@code x0 y0 x1 y1 ...} arrays (no repeated closing vertex), and the few
 * operations the WebGL exporter needs on them.
 */
final class Rings {

    /** Maximum distance (mm) between a curve and the chords that replace it. */
    static final double TOLERANCE_MM = 0.001;
    private static final int MAX_CHORDS = 1024;

    private Rings() {}

    /** Twice the signed area: positive for a counter-clockwise ring (Y up). */
    static double signedArea2(double[] ring) {
        int n = ring.length / 2;
        double a = 0;
        for (int i = 0, j = n - 1; i < n; j = i++) {
            a += (ring[2 * j] - ring[2 * i]) * (ring[2 * j + 1] + ring[2 * i + 1]);
        }
        return a;
    }

    static double[] reversed(double[] ring) {
        int n = ring.length / 2;
        double[] out = new double[ring.length];
        for (int i = 0; i < n; i++) {
            out[2 * i] = ring[2 * (n - 1 - i)];
            out[2 * i + 1] = ring[2 * (n - 1 - i) + 1];
        }
        return out;
    }

    static double[] ccw(double[] ring) {
        return signedArea2(ring) < 0 ? reversed(ring) : ring;
    }

    static double[] cw(double[] ring) {
        return signedArea2(ring) > 0 ? reversed(ring) : ring;
    }

    /**
     * Rings that came out of one {@link Area}: the Area keeps outlines and holes oppositely
     * oriented, so the ring with the largest area is an outline and fixes which way round is
     * which. Flip the lot when that outline runs clockwise.
     */
    static List<double[]> normalizeArea(List<double[]> rings) {
        if (rings.isEmpty()) return rings;
        double[] largest = rings.stream()
            .max(Comparator.comparingDouble(r -> Math.abs(signedArea2(r)))).orElseThrow();
        if (signedArea2(largest) >= 0) return rings;
        List<double[]> out = new ArrayList<>(rings.size());
        for (double[] r : rings) out.add(reversed(r));
        return out;
    }

    /** A Java2D shape as rings with outlines counter-clockwise and holes clockwise. */
    static List<double[]> ofShape(Shape shape, double flatness) {
        Area area = shape instanceof Area a ? a : new Area(shape);
        List<double[]> rings = new ArrayList<>();
        double[] seg = new double[6];
        double[] cur = new double[64];
        int n = 0;
        for (PathIterator it = area.getPathIterator(null, flatness); !it.isDone(); it.next()) {
            int type = it.currentSegment(seg);
            if (type == PathIterator.SEG_MOVETO) {
                if (n >= 6) rings.add(Arrays.copyOf(cur, n));
                n = 0;
            }
            if (type == PathIterator.SEG_MOVETO || type == PathIterator.SEG_LINETO) {
                if (n + 2 > cur.length) cur = Arrays.copyOf(cur, cur.length * 2);
                cur[n++] = seg[0];
                cur[n++] = seg[1];
            } else if (type == PathIterator.SEG_CLOSE) {
                if (n >= 6) rings.add(Arrays.copyOf(cur, n));
                n = 0;
            }
        }
        if (n >= 6) rings.add(Arrays.copyOf(cur, n));
        return normalizeArea(rings);
    }

    /** A ring placed by a flash transform; a mirroring transform reverses it to keep orientation. */
    static double[] transform(double[] ring, GraphicsTransform t) {
        int n = ring.length / 2;
        double[] out = new double[ring.length];
        for (int i = 0; i < n; i++) {
            double x = ring[2 * i], y = ring[2 * i + 1];
            out[2 * i] = t.applyX(x, y);
            out[2 * i + 1] = t.applyY(x, y);
        }
        return t.flipsOrientation() ? reversed(out) : out;
    }

    static double[] translate(double[] ring, double dx, double dy) {
        double[] out = ring.clone();
        for (int i = 0; i < out.length; i += 2) {
            out[i] += dx;
            out[i + 1] += dy;
        }
        return out;
    }

    /** Chords needed for a sweep (radians) of radius r to stay within {@link #TOLERANCE_MM}. */
    static int chords(double radius, double sweep) {
        if (radius <= TOLERANCE_MM) return 1;
        double step = 2 * Math.acos(1 - TOLERANCE_MM / radius);
        int n = (int) Math.ceil(Math.abs(sweep) / step);
        return Math.max(1, Math.min(MAX_CHORDS, n));
    }

    /** A counter-clockwise circle about (cx, cy). */
    static double[] circle(double cx, double cy, double r) {
        int n = Math.max(8, chords(r, 2 * Math.PI));
        double[] out = new double[2 * n];
        for (int i = 0; i < n; i++) {
            double a = 2 * Math.PI * i / n;
            out[2 * i] = cx + r * Math.cos(a);
            out[2 * i + 1] = cy + r * Math.sin(a);
        }
        return out;
    }

    /**
     * Sweep of an arc from (sx,sy) to (ex,ey) about (cx,cy), signed (positive counter-clockwise).
     * Equal start and end make a full circle, as Gerber's multi-quadrant mode means it.
     */
    static double sweep(double sx, double sy, double ex, double ey, double cx, double cy,
                        boolean clockwise) {
        double a0 = Math.atan2(sy - cy, sx - cx);
        double a1 = Math.atan2(ey - cy, ex - cx);
        double s;
        if (clockwise) {
            s = a0 - a1;
            if (s <= 1e-12) s += 2 * Math.PI;
            return -s;
        }
        s = a1 - a0;
        if (s <= 1e-12) s += 2 * Math.PI;
        return s;
    }

    /**
     * Append the arc's points after its start (the start itself is assumed present) to {@code out},
     * ending exactly on (ex, ey).
     */
    static void appendArc(DoubleList out, double sx, double sy, double ex, double ey,
                          double cx, double cy, boolean clockwise) {
        double r = Math.hypot(sx - cx, sy - cy);
        double sweep = sweep(sx, sy, ex, ey, cx, cy, clockwise);
        double a0 = Math.atan2(sy - cy, sx - cx);
        int n = chords(r, sweep);
        for (int i = 1; i < n; i++) {
            double a = a0 + sweep * i / n;
            out.add(cx + r * Math.cos(a));
            out.add(cy + r * Math.sin(a));
        }
        out.add(ex);
        out.add(ey);
    }

    /** Convex hull (Andrew's monotone chain) of packed points, counter-clockwise. */
    static double[] convexHull(double[] pts) {
        int n = pts.length / 2;
        if (n < 3) return pts.clone();
        Integer[] idx = new Integer[n];
        for (int i = 0; i < n; i++) idx[i] = i;
        Arrays.sort(idx, (a, b) -> pts[2 * a] != pts[2 * b]
            ? Double.compare(pts[2 * a], pts[2 * b]) : Double.compare(pts[2 * a + 1], pts[2 * b + 1]));
        int[] hull = new int[2 * n];
        int k = 0;
        for (int pass = 0; pass < 2; pass++) {
            int start = k;
            for (int j = 0; j < n; j++) {
                int i = idx[pass == 0 ? j : n - 1 - j];
                while (k >= start + 2 && cross(pts, hull[k - 2], hull[k - 1], i) <= 0) k--;
                hull[k++] = i;
            }
            k--; // last point of each chain is the first of the next
        }
        double[] out = new double[2 * k];
        for (int i = 0; i < k; i++) {
            out[2 * i] = pts[2 * hull[i]];
            out[2 * i + 1] = pts[2 * hull[i] + 1];
        }
        return out;
    }

    private static double cross(double[] p, int o, int a, int b) {
        return (p[2 * a] - p[2 * o]) * (p[2 * b + 1] - p[2 * o + 1])
             - (p[2 * a + 1] - p[2 * o + 1]) * (p[2 * b] - p[2 * o]);
    }

    /** A growable double array. */
    static final class DoubleList {
        double[] data = new double[32];
        int size;

        void add(double v) {
            if (size == data.length) data = Arrays.copyOf(data, data.length * 2);
            data[size++] = v;
        }

        double[] toArray() {
            return Arrays.copyOf(data, size);
        }
    }
}
