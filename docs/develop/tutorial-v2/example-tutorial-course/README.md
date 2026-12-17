# Example Tutorial Lesson

This directory illustrates one Playground Lesson before its files are uploaded:

```text
example-tutorial-course/
├── index.json
├── main_lesson.gox
├── project/
│   ├── main.spx
│   ├── Lita.spx
│   ├── Mushroom.spx
│   └── assets/
│       ├── index.json
│       ├── backdrop.svg
│       └── sprites/
│           ├── Lita/
│           │   ├── index.json
│           │   └── default.svg
│           └── Mushroom/
│               ├── index.json
│               └── default.svg
└── assets/
    ├── videos/
    │   └── step-to/
    │       ├── index.json
    │       └── step-to.mp4
    └── images/
        └── mushroom/
            ├── index.json
            └── mushroom.svg
```

`index.json` is the Tutorial Class Framework configuration. It locates the embedded SPX project, supplies Lesson-author-provided Copilot instructions that are not shown in the learner UI and selects the initial in-editor path.

`main_lesson.gox` is the conventional entry file for the Lesson-author-written XGo program. `project/` is an ordinary serialized SPX project that becomes an ownerless in-memory project while the learner works. The root `assets/` contains Lesson-local resources addressed by the Tutorial program; `assets/videos/step-to/index.json` declares the video resource and points to `step-to.mp4` relative to its own directory. Image resources follow the same shape under `assets/images/`: `assets/images/mushroom/index.json` declares the image named `mushroom` and points to `mushroom.svg`. Names are unique within each resource type, so a video and an image may share a name. No Tutorial Class Framework API addresses images yet; they are kept with the Lesson for APIs that will. The root `assets/` is independent of `project/assets/`, which belongs to the embedded SPX project.

After upload, `PlaygroundLesson.content` does not contain these file bodies directly. It contains a `FileCollection` whose keys are the relative paths shown here and whose values are universal URLs. Lesson APIs and PostgreSQL preserve that mapping without parsing this directory's internal contracts.

The files are intentionally small and focus on format and ownership boundaries rather than forming a production-ready lesson.

The example MP4 is an empty format placeholder; replace it with a playable video before previewing. Its manifest illustrates optional pixel dimensions (`width: 1280`, `height: 720`); remove or update them to match the replacement media. Both fields may be omitted.
