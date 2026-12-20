---
title: Private keys withheld after an example key on a line
kind: fix
area: app
---
A findings report now withholds a private key that follows an example key on the same line, as `docker inspect` prints variables, and one whose line breaks are written `&#0010;` or `&#x00A;`, or whose `/` PHP's JSON writes as `\/`.
