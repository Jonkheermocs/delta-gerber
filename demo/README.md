# Demo page

The viewer as plain files, with the server's answers made beforehand, so it runs on GitHub Pages:
https://jonkheermocs.github.io/delta-gerber/

"Compare speed" zooms in and out for four seconds along the same path with each renderer and counts the
frames. It measures drawing only; the files are ready-made, so loading here says nothing about how long
a server takes. The demo cannot open your own files: run the viewer for that (see the main README).

Rebuild it with the viewer server running:

    java -jar target/delta-gerber-*-jar-with-dependencies.jar
    node demo/build.mjs <output directory>

The result is published from the `gh-pages` branch.

## Boards

- Nucleo: ST MB1180 Rev C (NUCLEO-L031K6), under ST's reference material license, https://www.st.com/opla
- Panel of 12: that board stepped and repeated 4 x 3 by `build.mjs`, to have a large one
- Arduino Uno: from Arduino, Creative Commons Attribution Share-Alike, http://www.arduino.cc/en/Main/FAQ
