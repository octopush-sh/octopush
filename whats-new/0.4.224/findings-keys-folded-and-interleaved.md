---
title: Private keys withheld when folded or cut by another key
kind: fix
area: app
---
A findings report now withholds a private key cut on its line before another key, one whose value is folded early in its first line of key material, and one whose line below the header starts with an escape such as `\n` or `\"`.
