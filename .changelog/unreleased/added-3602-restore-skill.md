- **`POST /RestoreSkill` stores an archived skill with all its versions in one transaction, or nothing of it.** ([#3602](https://github.com/tpsdev-ai/flair/issues/3602))
  A stored version keeps its id and closing time. Only the operator may send it, with the instance's Basic administrator credential. `flair restore` does not use it yet.
