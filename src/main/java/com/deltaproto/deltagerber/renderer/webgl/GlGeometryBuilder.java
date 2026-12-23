package com.deltaproto.deltagerber.renderer.webgl;

import com.deltaproto.deltagerber.model.drill.DrillDocument;
import com.deltaproto.deltagerber.model.drill.DrillHit;
import com.deltaproto.deltagerber.model.drill.DrillOperation;
import com.deltaproto.deltagerber.model.drill.DrillSlot;
import com.deltaproto.deltagerber.model.gerber.GerberDocument;
import com.deltaproto.deltagerber.model.gerber.Polarity;
import com.deltaproto.deltagerber.model.gerber.aperture.Aperture;
import com.deltaproto.deltagerber.model.gerber.aperture.BlockAperture;
import com.deltaproto.deltagerber.model.gerber.aperture.CircleAperture;
import com.deltaproto.deltagerber.model.gerber.aperture.MacroAperture;
import com.deltaproto.deltagerber.model.gerber.aperture.ObroundAperture;
import com.deltaproto.deltagerber.model.gerber.aperture.PolygonAperture;
import com.deltaproto.deltagerber.model.gerber.aperture.RectangleAperture;
import com.deltaproto.deltagerber.model.gerber.operation.Arc;
import com.deltaproto.deltagerber.model.gerber.operation.Contour;
import com.deltaproto.deltagerber.model.gerber.operation.Draw;
import com.deltaproto.deltagerber.model.gerber.operation.Flash;
import com.deltaproto.deltagerber.model.gerber.operation.GraphicsObject;
import com.deltaproto.deltagerber.model.gerber.operation.GraphicsTransform;
import com.deltaproto.deltagerber.model.gerber.operation.Region;

import java.awt.Shape;
import java.util.ArrayList;
import java.util.IdentityHashMap;
import java.util.List;
import java.util.Map;

/**
 * Turns parsed documents into {@link GlLayerGeometry}: the same image the SVG renderer draws, as
 * capsules and winding-filled fans a GPU can rasterise directly.
 *
 * <p>Exact where the SVG renderer is exact — circles, round strokes and obrounds stay analytic
 * capsules — and within {@link Rings#TOLERANCE_MM} (1 µm) elsewhere: arcs in regions, holes in
 * apertures and macro curves are flattened to chords.
 */
public final class GlGeometryBuilder {

    private final double originX;
    private final double originY;
    /** Local outline rings of each aperture, built once however often it is flashed. */
    private final Map<Aperture, List<double[]>> localRings = new IdentityHashMap<>();

    public GlGeometryBuilder(double originX, double originY) {
        this.originX = originX;
        this.originY = originY;
    }

    // ------------------------------------------------------------------------------------------
    // Gerber
    // ------------------------------------------------------------------------------------------

    /**
     * The document as drawn. A negative copper image has to be turned into the copper it stands
     * for first ({@code MultiLayerSVGRenderer.positiveImages}), as {@link WebGLSceneExporter} does.
     */
    public GlLayerGeometry build(GerberDocument doc) {
        GlLayerGeometry g = new GlLayerGeometry(originX, originY);
        for (GraphicsObject obj : doc.getObjects()) {
            add(g, obj, obj.getPolarity() == Polarity.CLEAR);
        }
        return g;
    }

    private void add(GlLayerGeometry g, GraphicsObject obj, boolean clear) {
        if (obj instanceof Flash f) {
            flash(g, f, clear);
        } else if (obj instanceof Draw d) {
            draw(g, d, clear);
        } else if (obj instanceof Arc a) {
            arc(g, a, clear);
        } else if (obj instanceof Region r) {
            region(g, r, clear);
        }
    }

    private void flash(GlLayerGeometry g, Flash f, boolean clear) {
        Aperture ap = f.getAperture();
        if (ap == null) return;
        GraphicsTransform t = new GraphicsTransform(f.getX(), f.getY(), f.getRotation(), f.getScale(),
            f.isMirrorX(), f.isMirrorY());

        if (ap instanceof BlockAperture block) {
            // The parser expands block flashes into the object list; a document built by hand may
            // not have. Contents keep their own polarity, toggled when the block is flashed clear.
            for (GraphicsObject child : block.getObjects()) {
                add(g, child.transform(t), clear ^ (child.getPolarity() == Polarity.CLEAR));
            }
            return;
        }
        if (ap instanceof CircleAperture c && !c.hasHole()) {
            g.capsule(clear, f.getX(), f.getY(), f.getX(), f.getY(), c.getDiameter() / 2 * f.getScale());
            return;
        }
        if (ap instanceof ObroundAperture o && !o.hasHole() && o.getWidth() > 0 && o.getHeight() > 0) {
            double w = o.getWidth(), h = o.getHeight();
            double r = Math.min(w, h) / 2;
            double lx = w > h ? (w - h) / 2 : 0, ly = w > h ? 0 : (h - w) / 2;
            g.capsule(clear, t.applyX(-lx, -ly), t.applyY(-lx, -ly), t.applyX(lx, ly), t.applyY(lx, ly),
                r * f.getScale());
            return;
        }
        List<double[]> local = localRings(ap);
        if (local.isEmpty()) return;
        List<double[]> placed = new ArrayList<>(local.size());
        for (double[] ring : local) placed.add(Rings.transform(ring, t));
        g.shape(clear, placed);
    }

    private void draw(GlLayerGeometry g, Draw d, boolean clear) {
        Aperture ap = d.getAperture();
        if (ap instanceof CircleAperture c) {
            g.capsule(clear, d.getStartX(), d.getStartY(), d.getEndX(), d.getEndY(),
                c.getDiameter() / 2 * d.getStrokeScale());
            return;
        }
        double[] outline = sweepOutline(ap, d.getStrokeScale());
        if (outline == null) return;
        sweep(g, clear, outline, new double[]{d.getStartX(), d.getStartY(), d.getEndX(), d.getEndY()});
    }

    private void arc(GlLayerGeometry g, Arc a, boolean clear) {
        Rings.DoubleList pts = new Rings.DoubleList();
        pts.add(a.getStartX());
        pts.add(a.getStartY());
        Rings.appendArc(pts, a.getStartX(), a.getStartY(), a.getEndX(), a.getEndY(),
            a.getCenterX(), a.getCenterY(), a.isClockwise());
        double[] path = pts.toArray();

        Aperture ap = a.getAperture();
        if (ap instanceof CircleAperture c) {
            double r = c.getDiameter() / 2 * a.getStrokeScale();
            for (int i = 0; i + 3 < path.length; i += 2) {
                g.capsule(clear, path[i], path[i + 1], path[i + 2], path[i + 3], r);
            }
            return;
        }
        double[] outline = sweepOutline(ap, a.getStrokeScale());
        if (outline == null) return;
        sweep(g, clear, outline, path);
    }

    /** A non-round aperture dragged along a polyline: the hull of it at both ends of each chord. */
    private static void sweep(GlLayerGeometry g, boolean clear, double[] outline, double[] path) {
        List<double[]> hulls = new ArrayList<>();
        int m = outline.length / 2;
        for (int i = 0; i + 3 < path.length; i += 2) {
            double[] pts = new double[4 * m];
            for (int k = 0; k < m; k++) {
                pts[2 * k] = path[i] + outline[2 * k];
                pts[2 * k + 1] = path[i + 1] + outline[2 * k + 1];
                pts[2 * (m + k)] = path[i + 2] + outline[2 * k];
                pts[2 * (m + k) + 1] = path[i + 3] + outline[2 * k + 1];
            }
            hulls.add(Rings.convexHull(pts));
        }
        g.shape(clear, hulls);
    }

    /** Every outline point of an aperture, scaled, for sweeping; holes play no part in a stroke. */
    private double[] sweepOutline(Aperture ap, double scale) {
        if (ap == null) return null;
        List<double[]> rings = localRings(ap);
        Rings.DoubleList all = new Rings.DoubleList();
        for (double[] ring : rings) {
            if (Rings.signedArea2(ring) <= 0) continue; // holes
            for (double v : ring) all.add(v * scale);
        }
        return all.size >= 6 ? all.toArray() : null;
    }

    private void region(GlLayerGeometry g, Region r, boolean clear) {
        // Every contour of a region is filled on its own (they are not holes of each other), so
        // each is made counter-clockwise and the union falls out of non-zero winding. A contour
        // that cuts in to its own hole keeps the hole: the cut-in reverses along it.
        List<double[]> rings = new ArrayList<>(r.getContours().size());
        for (Contour c : r.getContours()) {
            Rings.DoubleList pts = new Rings.DoubleList();
            double x = c.getStartX(), y = c.getStartY();
            pts.add(x);
            pts.add(y);
            for (Contour.ContourSegment s : c.getSegments()) {
                if (s.isArc()) {
                    Rings.appendArc(pts, x, y, s.getX(), s.getY(), s.getCenterX(), s.getCenterY(), s.isClockwise());
                } else {
                    pts.add(s.getX());
                    pts.add(s.getY());
                }
                x = s.getX();
                y = s.getY();
            }
            double[] ring = pts.toArray();
            if (ring.length >= 6) rings.add(Rings.ccw(ring));
        }
        g.shape(clear, rings);
    }

    /** An aperture's outline about its own origin: outlines counter-clockwise, holes clockwise. */
    private List<double[]> localRings(Aperture ap) {
        return localRings.computeIfAbsent(ap, GlGeometryBuilder::buildLocalRings);
    }

    private static List<double[]> buildLocalRings(Aperture ap) {
        List<double[]> rings = new ArrayList<>(2);
        double hole = 0;
        if (ap instanceof CircleAperture c) {
            if (c.getDiameter() > 0) rings.add(Rings.circle(0, 0, c.getDiameter() / 2));
            hole = c.getHoleDiameter();
        } else if (ap instanceof RectangleAperture r) {
            double hw = r.getWidth() / 2, hh = r.getHeight() / 2;
            if (hw > 0 && hh > 0) rings.add(new double[]{-hw, -hh, hw, -hh, hw, hh, -hw, hh});
            hole = r.getHoleDiameter();
        } else if (ap instanceof ObroundAperture o) {
            double w = o.getWidth(), h = o.getHeight();
            if (w > 0 && h > 0) rings.add(obround(w, h));
            hole = o.getHoleDiameter();
        } else if (ap instanceof PolygonAperture p) {
            int n = p.getNumVertices();
            double rad = p.getOuterDiameter() / 2;
            if (n >= 3 && rad > 0) {
                double[] ring = new double[2 * n];
                for (int i = 0; i < n; i++) {
                    double a = Math.toRadians(p.getRotation() + 360.0 * i / n);
                    ring[2 * i] = rad * Math.cos(a);
                    ring[2 * i + 1] = rad * Math.sin(a);
                }
                rings.add(Rings.ccw(ring));
            }
            hole = p.getHoleDiameter();
        } else if (ap instanceof MacroAperture m) {
            Shape shape = m.getShape();
            if (shape != null) rings.addAll(Rings.ofShape(shape, Rings.TOLERANCE_MM));
        }
        if (hole > 0 && !rings.isEmpty()) {
            rings.add(Rings.cw(Rings.circle(0, 0, hole / 2)));
        }
        return rings;
    }

    /** A counter-clockwise obround of the given size about the origin. */
    private static double[] obround(double w, double h) {
        double r = Math.min(w, h) / 2;
        boolean horizontal = w >= h;
        double d = (Math.max(w, h) - 2 * r) / 2;
        int n = Math.max(4, Rings.chords(r, Math.PI));
        double[] out = new double[4 * (n + 1)];
        int k = 0;
        for (int end = 0; end < 2; end++) {
            // Horizontal: right cap from -90° to 90° about (+d,0), then left cap from 90° to 270°.
            double base = (horizontal ? -Math.PI / 2 : 0) + end * Math.PI;
            double cx = horizontal ? (end == 0 ? d : -d) : 0;
            double cy = horizontal ? 0 : (end == 0 ? d : -d);
            for (int i = 0; i <= n; i++) {
                double a = base + Math.PI * i / n;
                out[k++] = cx + r * Math.cos(a);
                out[k++] = cy + r * Math.sin(a);
            }
        }
        return out;
    }

    // ------------------------------------------------------------------------------------------
    // Drill and board
    // ------------------------------------------------------------------------------------------

    public GlLayerGeometry build(DrillDocument doc) {
        GlLayerGeometry g = new GlLayerGeometry(originX, originY);
        for (DrillOperation op : doc.getOperations()) {
            if (op.getTool() == null) continue;
            double r = op.getTool().getDiameter() / 2;
            if (op instanceof DrillHit h) {
                g.capsule(false, h.getX(), h.getY(), h.getX(), h.getY(), r);
            } else if (op instanceof DrillSlot s) {
                g.capsule(false, s.getStartX(), s.getStartY(), s.getEndX(), s.getEndY(), r);
            }
        }
        return g;
    }

    /** A filled Java2D shape, e.g. the board from {@code BoardOutline.toShape()}. */
    public GlLayerGeometry build(Shape shape) {
        GlLayerGeometry g = new GlLayerGeometry(originX, originY);
        if (shape != null) g.shape(false, Rings.ofShape(shape, Rings.TOLERANCE_MM));
        return g;
    }
}
