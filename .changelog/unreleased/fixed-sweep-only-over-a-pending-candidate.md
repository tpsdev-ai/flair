- **`POST /AutoPromoteCandidates` stores a new memory and its decision together, and every decision only over the pending candidate that it read.** ([#3639](https://github.com/tpsdev-ai/flair/issues/3639))
  When another write changes, decides or removes a candidate meanwhile, that write stands, and the sweep stores no new memory for it.
