package com.deltaproto.deltagerber.web;

import org.junit.jupiter.api.Test;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.Base64;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import static org.junit.jupiter.api.Assertions.*;

/**
 * The render response with {@code ?renderer=webgl}: a scene in place of the SVGs, everything else
 * the viewer shows unchanged, and the default answer still what existing hosts serve.
 */
class WebGlRenderResponseTest {

    private static final String[] BOARD = {
        "arduino-uno.gko", "arduino-uno.cmp", "arduino-uno.sol", "arduino-uno.stc", "arduino-uno.drd"};

    private static byte[] request(String... names) throws Exception {
        ByteArrayOutputStream body = new ByteArrayOutputStream();
        for (String name : names) {
            byte[] content = Files.readAllBytes(Path.of("testdata/arduino-uno", name));
            String type = name.endsWith(".drd") ? "drill" : "gerber";
            body.writeBytes(("FILE\t" + name + "\t" + type + "\tAUTO\t" + content.length + "\t\n")
                .getBytes(StandardCharsets.UTF_8));
            body.writeBytes(content);
            body.write('\n');
        }
        return body.toByteArray();
    }

    @Test
    void sceneReplacesTheSvgsAndNothingElse() throws Exception {
        byte[] body = request(BOARD);
        String webgl = GerberViewerServer.renderToJson(body, true);
        String svg = GerberViewerServer.renderToJson(body);

        assertFalse(webgl.contains("\"svg\":"));
        assertFalse(webgl.contains("Svg\":"));
        assertTrue(webgl.contains("\"realisticTop\":true"));
        assertTrue(webgl.contains("\"realisticBottom\":true"));

        assertTrue(svg.contains("\"svg\":\"<svg"));
        assertTrue(svg.contains("\"realisticTopSvg\":\"<svg"));
        assertFalse(svg.contains("\"scene\":"));

        // Layers, before the drawing, and components, warnings and board info, after it.
        assertEquals(svg.substring(0, svg.indexOf("\"svg\":")), webgl.substring(0, webgl.indexOf("\"scene\":")));
        assertEquals(svg.substring(svg.indexOf(",\"components\":")), webgl.substring(webgl.indexOf(",\"components\":")));
    }

    /** Drawing first and analysing afterwards gives, between them, what one request gives. */
    @Test
    void analysisCanFollowTheDrawing() throws Exception {
        byte[] body = request(BOARD);
        String whole = GerberViewerServer.renderToJson(body, true);
        String drawing = GerberViewerServer.renderToJson(body, true, false);
        String analysis = GerberViewerServer.analysisToJson(body);
        assertFalse(drawing.contains("\"pcbInfo\""));
        assertTrue(analysis.startsWith("{\"pcbInfo\":{"));
        assertEquals(whole, drawing.substring(0, drawing.length() - 1) + "," + analysis.substring(1));
    }

    private static byte[] with(byte[] body, String options) {
        byte[] line = ("OPTIONS\t" + options + "\n").getBytes(StandardCharsets.UTF_8);
        byte[] out = Arrays.copyOf(body, body.length + line.length);
        System.arraycopy(line, 0, out, body.length, line.length);
        return out;
    }

    /** A host that only knows renderToJson(body) serves whatever the page asked for in the body. */
    @Test
    void theBodySaysWhatIsWanted() throws Exception {
        byte[] body = request(BOARD);
        assertEquals(GerberViewerServer.renderToJson(body, true, false),
            GerberViewerServer.renderToJson(with(body, "renderer=webgl\tanalysis=later")));
        assertEquals(GerberViewerServer.renderToJson(body, false, false),
            GerberViewerServer.renderToJson(with(body, "renderer=svg\tanalysis=later")));
        assertEquals(GerberViewerServer.analysisToJson(body),
            GerberViewerServer.renderToJson(with(body, "analysis=only")));
    }

    /** One document is all a host has to serve. */
    @Test
    void thePageCarriesTheWebGlModule() {
        String html = GerberViewerServer.getIndexHtml();
        assertFalse(html.contains("__GL_MODULE__"));
        assertTrue(html.contains("export class GerberGLViewer"));
    }

    /** The page matches scene layers to its list by position. */
    @Test
    void sceneLayersAreInResponseOrder() throws Exception {
        String json = GerberViewerServer.renderToJson(request(BOARD), true);
        Matcher m = Pattern.compile("\"scene\":\"([^\"]+)\"").matcher(json);
        assertTrue(m.find());
        byte[] scene = Base64.getDecoder().decode(m.group(1));
        String header = new String(scene, 12, java.nio.ByteBuffer.wrap(scene)
            .order(java.nio.ByteOrder.LITTLE_ENDIAN).getInt(8), StandardCharsets.UTF_8);
        String[] names = Pattern.compile("\"name\":\"([^\"]+)\"").matcher(header).results()
            .map(r -> r.group(1)).toArray(String[]::new);
        assertArrayEquals(BOARD, Arrays.copyOf(names, BOARD.length));
        assertEquals("board", names[BOARD.length], "the resolved edge comes last");
    }

    @Test
    void aSideWithNothingToShowIsNotOffered() throws Exception {
        String json = GerberViewerServer.renderToJson(request("arduino-uno.cmp", "arduino-uno.stc"), true);
        assertTrue(json.contains("\"realisticTop\":true"));
        assertTrue(json.contains("\"realisticBottom\":false"));
    }
}
