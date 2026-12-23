package com.deltaproto.deltagerber.renderer.webgl;

import com.deltaproto.deltagerber.model.drill.DrillDocument;
import com.deltaproto.deltagerber.model.gerber.GerberDocument;
import com.deltaproto.deltagerber.parser.ExcellonParser;
import com.deltaproto.deltagerber.parser.GerberParser;
import com.deltaproto.deltagerber.renderer.svg.LayerType;
import com.deltaproto.deltagerber.renderer.svg.MultiLayerSVGRenderer.Layer;
import org.junit.jupiter.api.Test;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;

import static org.junit.jupiter.api.Assertions.*;

class WebGLSceneExporterTest {

    private static final String HEADER = "%FSLAX46Y46*%\n%MOMM*%\n";

    private static GlLayerGeometry build(String body) {
        GerberDocument doc = new GerberParser().parse(HEADER + body + "M02*\n");
        return new GlGeometryBuilder(0, 0).build(doc);
    }

    /** Signed area of each fan triangle: positive = counter-clockwise. */
    private static double[] triangleAreas(GlLayerGeometry.Run run) {
        float[] f = run.fan.data;
        double[] out = new double[run.fanVertexCount() / 3];
        for (int t = 0; t < out.length; t++) {
            int i = t * 6;
            out[t] = ((f[i + 2] - f[i]) * (f[i + 5] - f[i + 1]) - (f[i + 4] - f[i]) * (f[i + 3] - f[i + 1])) / 2;
        }
        return out;
    }

    @Test
    void circleFlashAndRoundDrawAreCapsules() {
        GlLayerGeometry g = build("%ADD10C,0.5*%\nD10*\nX1000000Y2000000D03*\nX0Y0D02*\nX3000000Y0D01*\n");
        assertEquals(1, g.getRuns().size());
        GlLayerGeometry.Run run = g.getRuns().get(0);
        assertEquals(2, run.capsuleCount());
        assertEquals(0, run.fanVertexCount());
        float[] c = run.capsules.data;
        assertArrayEquals(new float[]{1, 2, 1, 2, 0.25f}, java.util.Arrays.copyOfRange(c, 0, 5), 1e-6f);
        assertArrayEquals(new float[]{0, 0, 3, 0, 0.25f}, java.util.Arrays.copyOfRange(c, 5, 10), 1e-6f);
    }

    @Test
    void rectangleFlashIsTwoCounterClockwiseTriangles() {
        GlLayerGeometry g = build("%ADD10R,2X1*%\nD10*\nX0Y0D03*\n");
        GlLayerGeometry.Run run = g.getRuns().get(0);
        assertEquals(6, run.fanVertexCount());
        double total = 0;
        for (double a : triangleAreas(run)) {
            assertTrue(a >= 0, "fan triangle should be counter-clockwise");
            total += a;
        }
        assertEquals(2.0, total, 1e-6);
        assertArrayEquals(new double[]{-1, -0.5, 1, 0.5}, g.bounds(), 1e-9);
    }

    @Test
    void obroundFlashIsOneExactCapsule() {
        GlLayerGeometry g = build("%ADD10O,3X1*%\nD10*\nX0Y0D03*\n");
        GlLayerGeometry.Run run = g.getRuns().get(0);
        assertEquals(1, run.capsuleCount());
        float[] c = run.capsules.data;
        assertEquals(-1, c[0], 1e-6);
        assertEquals(1, c[2], 1e-6);
        assertEquals(0.5, c[4], 1e-6);
    }

    @Test
    void polarityChangesSplitRuns() {
        GlLayerGeometry g = build("%ADD10C,1*%\nD10*\nX0Y0D03*\n%LPC*%\nX0Y0D03*\n%LPD*%\nX1000000Y0D03*\nX2000000Y0D03*\n");
        assertEquals(3, g.getRuns().size());
        assertFalse(g.getRuns().get(0).isClear());
        assertTrue(g.getRuns().get(1).isClear());
        assertEquals(2, g.getRuns().get(2).capsuleCount());
    }

    @Test
    void clockwiseRegionIsNormalizedToCounterClockwise() {
        // Unit square drawn clockwise.
        GlLayerGeometry g = build("G36*\nX0Y0D02*\nG01*\nX0Y1000000D01*\nX1000000Y1000000D01*\nX1000000Y0D01*\nX0Y0D01*\nG37*\n");
        double total = 0;
        for (double a : triangleAreas(g.getRuns().get(0))) total += a;
        assertEquals(1.0, total, 1e-6);
    }

    @Test
    void apertureHoleWindsTheOtherWay() {
        GlLayerGeometry g = build("%ADD10R,2X2X1*%\nD10*\nX0Y0D03*\n");
        double total = 0;
        for (double a : triangleAreas(g.getRuns().get(0))) total += a;
        // 4 mm² square less a Ø1 hole: net winding area.
        // The hole is a 1 µm-tolerance polygon inscribed in the circle: slightly smaller.
        assertEquals(4 - Math.PI * 0.25, total, 5e-3);
    }

    @Test
    void mirroredMacroFlashKeepsOrientation() {
        GlLayerGeometry g = build("%AMTRI*4,1,3,0,0,1,0,0,1,0,0,0*%\n%ADD10TRI*%\n%LMX*%\nD10*\nX0Y0D03*\n");
        double total = 0;
        for (double a : triangleAreas(g.getRuns().get(0))) total += a;
        assertEquals(0.5, total, 1e-6);
    }

    @Test
    void convexHullIsCounterClockwise() {
        double[] hull = Rings.convexHull(new double[]{0, 0, 2, 0, 1, 1, 2, 2, 0, 2, 1, 0.5});
        assertEquals(8, hull.length);
        assertTrue(Rings.signedArea2(hull) > 0);
    }

    /** A negative plane draws its clearances; the scene has to hold the copper around them. */
    @Test
    void negativePlaneIsExportedAsCopper() {
        GerberDocument plane = new GerberParser().parse("%TF.FilePolarity,Negative*%\n" + HEADER
            + "%ADD10C,0.2*%\n%ADD11C,1*%\nD10*\nX0Y0D02*\nX10000000Y0D01*\nX10000000Y10000000D01*\n"
            + "X0Y10000000D01*\nX0Y0D01*\nD11*\nX5000000Y5000000D03*\nM02*\n");
        byte[] scene = new WebGLSceneExporter().setIncludeBoard(false).export(
            List.of(new Layer("plane.gp1", plane).setLayerType(LayerType.COPPER_INNER)));
        ByteBuffer buf = ByteBuffer.wrap(scene).order(ByteOrder.LITTLE_ENDIAN);
        int p = 12 + buf.getInt(8);
        assertEquals(2, buf.getInt(p), "a dark field, then the clearances");
        assertEquals(0, buf.getInt(p + 4));
        assertTrue(buf.getInt(p + 12) > 0, "the field is a filled region");
        assertEquals(1, buf.getInt(p + 16), "clearances are clear");
        assertEquals(5, buf.getInt(p + 20), "four edge strokes and an antipad");
    }

    @Test
    void arduinoSceneRoundTrips() throws Exception {
        Path dir = Path.of("testdata/arduino-uno");
        List<Layer> layers = new ArrayList<>();
        GerberParser gp = new GerberParser();
        Object[][] files = {
            {"arduino-uno.gko", LayerType.OUTLINE}, {"arduino-uno.cmp", LayerType.COPPER_TOP},
            {"arduino-uno.sol", LayerType.COPPER_BOTTOM}, {"arduino-uno.stc", LayerType.SOLDERMASK_TOP},
            {"arduino-uno.sts", LayerType.SOLDERMASK_BOTTOM}, {"arduino-uno.plc", LayerType.SILKSCREEN_TOP},
        };
        for (Object[] f : files) {
            GerberDocument doc = gp.parse(Files.readString(dir.resolve((String) f[0])));
            layers.add(new Layer((String) f[0], doc).setLayerType((LayerType) f[1]).setColor("#ff0000"));
        }
        DrillDocument drill = new ExcellonParser().parse(Files.readString(dir.resolve("arduino-uno.drd")));
        layers.add(new Layer("arduino-uno.drd", drill).setLayerType(LayerType.DRILL));

        byte[] scene = new WebGLSceneExporter().export(layers);
        ByteBuffer buf = ByteBuffer.wrap(scene).order(ByteOrder.LITTLE_ENDIAN);
        assertEquals("DGLS", new String(scene, 0, 4, StandardCharsets.US_ASCII));
        assertEquals(1, buf.getInt(4));
        int jsonLen = buf.getInt(8);
        assertEquals(0, jsonLen % 4);
        String json = new String(scene, 12, jsonLen, StandardCharsets.UTF_8);
        assertTrue(json.contains("\"kind\":\"board\""), "board outline should be included");
        assertTrue(json.contains("\"layerType\":\"COPPER_TOP\""));

        // Every layer blob's declared counts must account for exactly its length.
        int p = 12 + jsonLen;
        int layersSeen = 0;
        while (p < scene.length) {
            int runs = buf.getInt(p);
            long caps = 0, fans = 0;
            for (int r = 0; r < runs; r++) {
                caps += buf.getInt(p + 4 + 12 * r + 4);
                fans += buf.getInt(p + 4 + 12 * r + 8);
            }
            assertTrue(caps + fans > 0, "layer " + layersSeen + " is empty");
            p += 4 + 12 * runs + 20 * caps + 8 * fans;
            layersSeen++;
        }
        assertEquals(scene.length, p);
        assertEquals(layers.size() + 1, layersSeen);
    }
}
