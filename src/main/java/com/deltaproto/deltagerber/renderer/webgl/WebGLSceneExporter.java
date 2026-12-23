package com.deltaproto.deltagerber.renderer.webgl;

import com.deltaproto.deltagerber.renderer.svg.BoardOutline;
import com.deltaproto.deltagerber.renderer.svg.LayerType;
import com.deltaproto.deltagerber.renderer.svg.MultiLayerSVGRenderer;
import com.deltaproto.deltagerber.renderer.svg.MultiLayerSVGRenderer.Layer;
import com.deltaproto.deltagerber.model.gerber.BoundingBox;

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * Packs a whole layer set into one binary <em>scene</em> for the browser's WebGL viewer
 * ({@code delta-gerber-gl.js}).
 *
 * <p>Where the SVG path sends the browser a document it must parse, lay out and re-rasterise on
 * every pan and zoom, the scene is a handful of flat float arrays that go straight into GPU
 * buffers. A board whose SVG brings the browser to a crawl pans at full frame rate.
 *
 * <pre>
 * "DGLS"            magic
 * u32 version       = 1
 * u32 jsonLength
 * u8[jsonLength]    UTF-8 JSON header, padded with spaces to a multiple of 4
 * layer blobs       each a {@link GlLayerGeometry#toBytes()}, at the offsets the header gives
 * </pre>
 *
 * The header: {@code {"version":1,"origin":[x,y],"bounds":[minX,minY,maxX,maxY],
 * "layers":[{"name","id","kind","layerType","color","opacity","offset","length",
 * "runs","capsules","fanVertices"}]}}. {@code kind} is {@code gerber}, {@code drill} or
 * {@code board} (the resolved board outline, used by the realistic view). Coordinates in the blobs
 * and in {@code bounds} are relative to {@code origin}, millimetres, Y up.
 */
public final class WebGLSceneExporter {

    public static final int VERSION = 1;
    private static final byte[] MAGIC = {'D', 'G', 'L', 'S'};

    private boolean includeBoard = true;

    /** Whether to resolve and include the board outline (needed for the realistic view). */
    public WebGLSceneExporter setIncludeBoard(boolean includeBoard) {
        this.includeBoard = includeBoard;
        return this;
    }

    /** One entry of the scene: what the client needs to know about a layer, and its geometry. */
    public record Entry(String name, String id, String kind, String layerType, String color,
                        double opacity, GlLayerGeometry geometry) {
    }

    /**
     * The scene for a layer set, in the order given (which is the order the "all layers" view
     * stacks them). Names, colours, opacities and layer types come from the {@link Layer}s.
     */
    public byte[] export(List<Layer> layers) {
        // Negative planes (Altium) become the copper they stand for, as in every SVG entry point.
        layers = new MultiLayerSVGRenderer().positiveImages(layers);
        double[] box = unionBounds(layers);
        double ox = box == null ? 0 : (box[0] + box[2]) / 2;
        double oy = box == null ? 0 : (box[1] + box[3]) / 2;
        // Round the origin to a whole micron so origin + offset reproduces file coordinates.
        ox = Math.round(ox * 1000) / 1000.0;
        oy = Math.round(oy * 1000) / 1000.0;

        GlGeometryBuilder builder = new GlGeometryBuilder(ox, oy);
        List<Entry> entries = new ArrayList<>();
        for (Layer layer : layers) {
            GlLayerGeometry g;
            String kind;
            if (layer.isGerber()) {
                g = builder.build(layer.getGerberDoc());
                kind = "gerber";
            } else if (layer.isDrill()) {
                g = builder.build(layer.getDrillDoc());
                kind = "drill";
            } else {
                continue;
            }
            entries.add(new Entry(layer.getName(), idOf(layer.getName()), kind,
                layer.getLayerType() == null ? null : layer.getLayerType().name(),
                layer.getColor(), layer.getOpacity(), g));
        }
        if (includeBoard) {
            BoardOutline outline = new MultiLayerSVGRenderer().resolveBoardOutline(layers);
            if (outline != null && !outline.isEmpty()) {
                GlLayerGeometry board = builder.build(outline.toShape());
                if (!board.isEmpty()) {
                    entries.add(new Entry("board", "__board", "board", LayerType.OUTLINE.name(),
                        "#666666", 1.0, board));
                }
            }
        }
        return pack(ox, oy, entries);
    }

    /** Pack prepared entries; all must share the origin (ox, oy). */
    public static byte[] pack(double ox, double oy, List<Entry> entries) {
        double minX = Double.POSITIVE_INFINITY, minY = Double.POSITIVE_INFINITY;
        double maxX = Double.NEGATIVE_INFINITY, maxY = Double.NEGATIVE_INFINITY;
        List<byte[]> blobs = new ArrayList<>();
        for (Entry e : entries) {
            blobs.add(e.geometry().toBytes());
            double[] b = e.geometry().bounds();
            if (b != null) {
                minX = Math.min(minX, b[0]);
                minY = Math.min(minY, b[1]);
                maxX = Math.max(maxX, b[2]);
                maxY = Math.max(maxY, b[3]);
            }
        }
        if (minX > maxX) {
            minX = minY = maxX = maxY = 0;
            ox = oy = 0;
        }

        StringBuilder json = new StringBuilder(256 + 200 * entries.size());
        json.append("{\"version\":").append(VERSION)
            .append(",\"origin\":[").append(num(ox)).append(',').append(num(oy)).append(']')
            .append(",\"bounds\":[").append(num(minX - ox)).append(',').append(num(minY - oy))
            .append(',').append(num(maxX - ox)).append(',').append(num(maxY - oy)).append(']')
            .append(",\"layers\":[");
        int offset = 0;
        for (int i = 0; i < entries.size(); i++) {
            Entry e = entries.get(i);
            GlLayerGeometry g = e.geometry();
            if (i > 0) json.append(',');
            json.append("{\"name\":").append(str(e.name()))
                .append(",\"id\":").append(str(e.id()))
                .append(",\"kind\":").append(str(e.kind()))
                .append(",\"layerType\":").append(str(e.layerType()))
                .append(",\"color\":").append(str(e.color()))
                .append(",\"opacity\":").append(num(e.opacity()))
                .append(",\"offset\":").append(offset)
                .append(",\"length\":").append(blobs.get(i).length)
                .append(",\"runs\":").append(g.getRuns().size())
                .append(",\"capsules\":").append(g.capsuleCount())
                .append(",\"fanVertices\":").append(g.fanVertexCount())
                .append('}');
            offset += blobs.get(i).length;
        }
        json.append("]}");

        byte[] header = json.toString().getBytes(StandardCharsets.UTF_8);
        int padded = (header.length + 3) & ~3;
        ByteArrayOutputStream out = new ByteArrayOutputStream(12 + padded + offset);
        out.writeBytes(MAGIC);
        out.writeBytes(ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN)
            .putInt(VERSION).putInt(padded).array());
        out.writeBytes(header);
        for (int i = header.length; i < padded; i++) out.write(' ');
        for (byte[] blob : blobs) out.writeBytes(blob);
        return out.toByteArray();
    }

    private static double[] unionBounds(List<Layer> layers) {
        double[] box = null;
        for (Layer layer : layers) {
            BoundingBox b = layer.getBoundingBox();
            if (b == null || !b.isValid()) continue;
            if (box == null) {
                box = new double[]{b.getMinX(), b.getMinY(), b.getMaxX(), b.getMaxY()};
            } else {
                box[0] = Math.min(box[0], b.getMinX());
                box[1] = Math.min(box[1], b.getMinY());
                box[2] = Math.max(box[2], b.getMaxX());
                box[3] = Math.max(box[3], b.getMaxY());
            }
        }
        return box;
    }

    /** The same id the SVG renderer and viewer give a layer. */
    static String idOf(String name) {
        return name == null ? "" : name.replaceAll("[^a-zA-Z0-9._-]", "_");
    }

    private static String num(double v) {
        if (!Double.isFinite(v)) return "0";
        return String.format(Locale.US, "%.6f", v);
    }

    private static String str(String s) {
        if (s == null) return "null";
        StringBuilder sb = new StringBuilder(s.length() + 2).append('"');
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"' -> sb.append("\\\"");
                case '\\' -> sb.append("\\\\");
                case '\n' -> sb.append("\\n");
                case '\r' -> sb.append("\\r");
                case '\t' -> sb.append("\\t");
                default -> {
                    if (c < 0x20) sb.append(String.format("\\u%04x", (int) c));
                    else sb.append(c);
                }
            }
        }
        return sb.append('"').toString();
    }
}
