---
title: Project names keep accented letters
kind: fix
area: app
---
A project named from a prompt now keeps an accented letter as its plain one: "página de recetas"
becomes `pagina-recetas`, not `pgina-recetas`. Spanish filler words are left out as English ones
are, and branch names derived from a task follow the same rule.
