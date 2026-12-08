#pragma once
#include <QWidget>

#ifndef ZETTA_VERSION
#define ZETTA_VERSION "0.7.2"
#endif

// Asks GitHub for the latest release and offers the setup exe when it is newer.
void checkForUpdate(QWidget* parent);
