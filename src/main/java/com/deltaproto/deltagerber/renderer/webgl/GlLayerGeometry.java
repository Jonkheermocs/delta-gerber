package com.deltaproto.deltagerber.renderer.webgl;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

/**
 * One layer's image as GPU-ready primitives, in millimetres, Y up.
 *
 * <p>Gerber is a painter's model: objects are applied in order, a dark one adding to the image and
 * a clear one erasing what is under it. That order only matters where the polarity changes, so
 * the layer is stored as a sequence of <em>runs</em> — maximal stretches of one polarity — and
 * inside a run the objects are a plain union that the GPU may draw in any order.
 *
 * <p>Every object in a run is one of two primitives:
 * <ul>
 *   <li><b>capsule</b> {@code x1 y1 x2 y2 r} — every round thing: a circle flash (both ends equal),
 *       a round-aperture draw, one chord of a round-aperture arc, an obround flash, a drill hit or
 *       slot. The client draws it as an instanced quad with an exact signed-distance edge, so it
 *       stays sharp at any zoom.</li>
 *   <li><b>fan</b> — a closed ring, triangulated as a fan from its first vertex. Fans are filled by
 *       winding number on the GPU (stencil increment on front faces, decrement on back faces), so
 *       no CPU triangulation is needed and concave rings, cut-ins and holes all come out right. A
 *       ring's orientation matters: an outline is counter-clockwise, a hole in it clockwise.</li>
 * </ul>
 *
 * <p>Coordinates are stored as float32 relative to an origin chosen by the caller (usually the
 * centre of the whole set), which keeps sub-micron precision on boards placed far from 0,0.
 */
public final class GlLayerGeometry {

    /** One stretch of a single polarity. */
    public static final class Run {
        final boolean clear;
        final FloatList capsules = new FloatList();
        final FloatList fan = new FloatList();

        Run(boolean clear) {
            this.clear = clear;
        }

        public boolean isClear() { return clear; }
        public int capsuleCount() { return capsules.size / 5; }
        public int fanVertexCount() { return fan.size / 2; }
    }

    private final List<Run> runs = new ArrayList<>();
    private final double originX;
    private final double originY;
    private double minX = Double.POSITIVE_INFINITY, minY = Double.POSITIVE_INFINITY;
    private double maxX = Double.NEGATIVE_INFINITY, maxY = Double.NEGATIVE_INFINITY;

    public GlLayerGeometry(double originX, double originY) {
        this.originX = originX;
        this.originY = originY;
    }

    public double getOriginX() { return originX; }
    public double getOriginY() { return originY; }
    public List<Run> getRuns() { return runs; }

    public boolean isEmpty() {
        for (Run run : runs) {
            if (run.capsules.size > 0 || run.fan.size > 0) return false;
        }
        return true;
    }

    public int capsuleCount() {
        int n = 0;
        for (Run run : runs) n += run.capsuleCount();
        return n;
    }

    public int fanVertexCount() {
        int n = 0;
        for (Run run : runs) n += run.fanVertexCount();
        return n;
    }

    /** Inked extent in absolute mm as {minX, minY, maxX, maxY}, or null when empty. */
    public double[] bounds() {
        return minX <= maxX ? new double[]{minX, minY, maxX, maxY} : null;
    }

    private Run run(boolean clear) {
        Run last = runs.isEmpty() ? null : runs.get(runs.size() - 1);
        if (last == null || last.clear != clear) {
            last = new Run(clear);
            runs.add(last);
        }
        return last;
    }

    /** A round stroke (or, with equal ends, a disc) of radius {@code r}, absolute mm. */
    public void capsule(boolean clear, double x1, double y1, double x2, double y2, double r) {
        if (!(r > 0) || !Double.isFinite(x1 + y1 + x2 + y2 + r)) return;
        FloatList c = run(clear).capsules;
        c.add((float) (x1 - originX));
        c.add((float) (y1 - originY));
        c.add((float) (x2 - originX));
        c.add((float) (y2 - originY));
        c.add((float) r);
        grow(Math.min(x1, x2) - r, Math.min(y1, y2) - r);
        grow(Math.max(x1, x2) + r, Math.max(y1, y2) + r);
    }

    /**
     * One filled shape made of rings, absolute mm, packed {@code x0 y0 x1 y1 ...} per ring. The
     * rings are filled together by non-zero winding: give outlines counter-clockwise and holes
     * clockwise (see {@link Rings#normalize}).
     */
    public void shape(boolean clear, List<double[]> rings) {
        if (rings.isEmpty()) return;
        FloatList fan = run(clear).fan;
        for (double[] ring : rings) {
            int n = ring.length / 2;
            if (n < 3) continue;
            float ax = (float) (ring[0] - originX), ay = (float) (ring[1] - originY);
            for (int i = 1; i + 1 < n; i++) {
                fan.add(ax);
                fan.add(ay);
                fan.add((float) (ring[2 * i] - originX));
                fan.add((float) (ring[2 * i + 1] - originY));
                fan.add((float) (ring[2 * i + 2] - originX));
                fan.add((float) (ring[2 * i + 3] - originY));
            }
            for (int i = 0; i < n; i++) grow(ring[2 * i], ring[2 * i + 1]);
        }
    }

    private void grow(double x, double y) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
    }

    /**
     * The binary form the JS client reads, little-endian:
     * <pre>
     * u32 runCount
     * runCount × { u32 flags (bit0 = clear), u32 capsuleCount, u32 fanVertexCount }
     * f32[5 × Σ capsuleCount]   capsules of every run, in run order
     * f32[2 × Σ fanVertexCount] fan vertices of every run, in run order
     * </pre>
     */
    public byte[] toBytes() {
        int caps = 0, fans = 0;
        for (Run run : runs) {
            caps += run.capsules.size;
            fans += run.fan.size;
        }
        ByteBuffer buf = ByteBuffer.allocate(4 + runs.size() * 12 + (caps + fans) * 4)
            .order(ByteOrder.LITTLE_ENDIAN);
        buf.putInt(runs.size());
        for (Run run : runs) {
            buf.putInt(run.clear ? 1 : 0);
            buf.putInt(run.capsuleCount());
            buf.putInt(run.fanVertexCount());
        }
        for (Run run : runs) run.capsules.writeTo(buf);
        for (Run run : runs) run.fan.writeTo(buf);
        return buf.array();
    }

    /** A growable float array: a layer can carry millions of coordinates. */
    static final class FloatList {
        float[] data = new float[64];
        int size;

        void add(float v) {
            if (size == data.length) data = Arrays.copyOf(data, data.length * 2);
            data[size++] = v;
        }

        void writeTo(ByteBuffer buf) {
            for (int i = 0; i < size; i++) buf.putFloat(data[i]);
        }
    }
}
