---
title: Private keys withheld in more encodings
kind: fix
area: app
---
A findings report now withholds a private key whose line breaks a tool wrote as `\u000a`, `%0A` or `&#10;`, or form-encoded, or in .NET's JSON with `+` as `+`. The secret guard stops a commit holding one too.
